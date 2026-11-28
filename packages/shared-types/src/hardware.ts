export interface HardwareAvailability {
  available: boolean;
  reason?: string;
}
export interface HardwareJob {
  id: string;
  status: "submitted" | "confirmed" | "unavailable" | "uncertain";
  message: string;
}
export interface BarcodeScannerAdapter {
  kind: "keyboard-wedge";
  focus(): void;
}
export interface ReceiptPrinterAdapter {
  availability(): Promise<HardwareAvailability>;
  print(
    receiptId: string,
    jobId: string,
    lines: readonly string[],
  ): Promise<HardwareJob>;
}
export interface CashDrawerAdapter {
  open(jobId: string): Promise<HardwareJob>;
}
export interface WeighingScaleAdapter {
  readStable(): Promise<
    | {
        status: "stable";
        netKilograms: string;
        deviceId: string;
        measuredAt: string;
      }
    | { status: "unavailable" | "unstable"; reason: string }
  >;
}
export interface CustomerDisplayAdapter {
  show(input: {
    currency: "LKR";
    total: string;
    line: string;
  }): Promise<HardwareAvailability>;
  clear(): Promise<void>;
}
export interface PaymentTerminalAdapter {
  availability(): Promise<HardwareAvailability>;
  request(input: {
    attemptId: string;
    amount: string;
    currency: "LKR";
    idempotencyKey: string;
  }): Promise<{
    status: "pending" | "unavailable";
    providerReference?: string;
  }>;
}
