import { Injectable } from "@nestjs/common";
import { createHash, randomUUID } from "node:crypto";
import type { Sql } from "../identity/store.js";
export interface DocumentStorage {
  put(
    tx: Sql,
    scope: { organizationId: string; branchId: string; documentId: string },
    name: string,
    mime: string,
    content: Buffer,
  ): Promise<string>;
  get(
    tx: Sql,
    organizationId: string,
    id: string,
  ): Promise<
    | {
        id: string;
        document_id: string;
        name: string;
        mime: string;
        sha256: string;
        content: Buffer;
      }
    | undefined
  >;
}
@Injectable()
export class PostgresDocuments implements DocumentStorage {
  async put(
    tx: Sql,
    scope: { organizationId: string; branchId: string; documentId: string },
    name: string,
    mime: string,
    content: Buffer,
  ) {
    if (!content.length || content.length > 2097152)
      throw Error("Document size outside storage limit");
    const id = randomUUID();
    await tx.query(
      "INSERT INTO procurement.files(id,organization_id,branch_id,document_id,name,mime,sha256,content) VALUES($1,$2,$3,$4,$5,$6,$7,$8)",
      [
        id,
        scope.organizationId,
        scope.branchId,
        scope.documentId,
        name,
        mime,
        createHash("sha256").update(content).digest("hex"),
        content,
      ],
    );
    return id;
  }
  async get(tx: Sql, organizationId: string, id: string) {
    const [file] = await tx.query<{
      id: string;
      document_id: string;
      name: string;
      mime: string;
      sha256: string;
      content: Buffer;
    }>(
      "SELECT id,document_id,name,mime,sha256,content FROM procurement.files WHERE id=$1 AND organization_id=$2",
      [id, organizationId],
    );
    if (
      file &&
      createHash("sha256").update(Buffer.from(file.content)).digest("hex") !==
        file.sha256
    )
      throw Error("Stored document integrity mismatch");
    return file;
  }
}
// Minimal standards-based PDF writer: no HTML execution, remote URLs or filesystem paths.
// Built-in Helvetica uses printable ASCII; original Unicode snapshots remain in PostgreSQL.
export function purchaseOrderPdf(lines: string[]): Buffer {
  const safe = (s: string) =>
    s.replace(/[^\x20-\x7e]/g, "?").replace(/[\\()]/g, "\\$&");
  lines = lines.flatMap((line) => line.match(/.{1,85}/g) ?? [""]);
  const pages: string[][] = [];
  for (let i = 0; i < lines.length; i += 46) pages.push(lines.slice(i, i + 46));
  if (!pages.length) pages.push([]);
  const objects: string[] = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>",
  ];
  const kids: number[] = [];
  for (const [index, page] of pages.entries()) {
    const pageId = objects.length + 1,
      streamId = pageId + 1;
    kids.push(pageId);
    const stream =
      "BT /F1 10 Tf 40 800 Td 16 TL " +
      page
        .map((line, i) => (i ? "T* " : "") + "(" + safe(line) + ") Tj")
        .join("\n") +
      "\nT* (Page " +
      (index + 1) +
      " / " +
      pages.length +
      ") Tj ET";
    objects.push(
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R >> >> /Contents " +
        streamId +
        " 0 R >>",
      "<< /Length " +
        Buffer.byteLength(stream) +
        " >>\nstream\n" +
        stream +
        "\nendstream",
    );
  }
  objects[1] =
    "<< /Type /Pages /Kids [" +
    kids.map((k) => k + " 0 R").join(" ") +
    "] /Count " +
    kids.length +
    " >>";
  let body = "%PDF-1.4\n";
  const offsets = [0];
  objects.forEach((object, i) => {
    offsets.push(Buffer.byteLength(body));
    body += i + 1 + " 0 obj\n" + object + "\nendobj\n";
  });
  const start = Buffer.byteLength(body);
  body +=
    "xref\n0 " +
    offsets.length +
    "\n0000000000 65535 f \n" +
    offsets
      .slice(1)
      .map((o) => String(o).padStart(10, "0") + " 00000 n \n")
      .join("") +
    "trailer\n<< /Size " +
    offsets.length +
    " /Root 1 0 R >>\nstartxref\n" +
    start +
    "\n%%EOF\n";
  return Buffer.from(body);
}
