import { parsePosDraft, type PosDraft } from "@retail/api-client";
function database(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open("retailcore-pos", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("drafts");
    request.onerror = () =>
      reject(new Error("Local basket storage unavailable"));
    request.onsuccess = () => resolve(request.result);
  });
}
export async function readDraft(key: string): Promise<PosDraft | null> {
  const db = await database();
  try {
    return await new Promise((resolve, reject) => {
      const request = db.transaction("drafts").objectStore("drafts").get(key);
      request.onerror = () => reject(new Error("Could not recover basket"));
      request.onsuccess = () => {
        if (!request.result) return resolve(null);
        try {
          resolve(parsePosDraft(request.result));
        } catch {
          reject(
            new Error(
              "Stored basket is invalid; retain the device for support before clearing storage",
            ),
          );
        }
      };
    });
  } finally {
    db.close();
  }
}
export async function writeDraft(key: string, draft: PosDraft) {
  const db = await database();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction("drafts", "readwrite");
      tx.objectStore("drafts").put(draft, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(new Error("Could not save basket locally"));
      tx.onabort = () => reject(new Error("Basket save aborted"));
    });
  } finally {
    db.close();
  }
}
