/** Tool receipts from one completed provider turn. Patches are captured when the tool succeeds. */
export interface TurnFileEdit {
  path: string;
  previousPath?: string;
  patch: string;
  added: number;
  removed: number;
  truncated?: boolean;
}
export interface TurnCheck { name: string; state: string; url?: string }
export interface ChatTurnActivity {
  edits: TurnFileEdit[];
  pullRequests: string[];
  checks: TurnCheck[];
  partial?: boolean;
}
