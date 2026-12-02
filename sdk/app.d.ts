export interface Workspace { id: string; slug: string; name: string }
export interface Task {
  id: string;
  state: 'awaiting_approval' | 'queued' | 'running' | 'waiting_external' | 'completed' | 'failed' | 'cancelled' | 'uncertain';
  kind: 'notification' | 'agent_read' | 'runtime' | 'physical_action';
  run_at: string;
  attempts?: number;
  error_code?: string | null;
  result?: unknown;
}
export interface FileMetadata { id: string; name: string; sha256: string; created_at: string; size_bytes?: number }
export interface Row { id: string; created_at: string; updated_at: string; [key: string]: unknown }
export interface Table<T extends Row = Row> {
  list(query?: Record<string,string>): Promise<T[]>;
  create(values: Record<string,unknown>): Promise<T>;
  update(id: string, values: Record<string,unknown>): Promise<T>;
  remove(id: string): Promise<{ deleted: string }>;
}
export class AppError extends Error { status: number; code: string; detail: unknown }
export interface Client {
  context: { installationId: string; appId: string; workspace: Workspace; settings: Record<string,unknown>; surfaceId: string };
  scope: string[];
  can(permission: string): boolean;
  table<T extends Row = Row>(name: string): Table<T>;
  contacts: {
    list(query?: Record<string,string>): Promise<Row[]>;
    upsert(contact: Record<string,unknown>): Promise<Row>;
    remove(id: string): Promise<{deleted: string}>;
  };
  files: {
    list(): Promise<FileMetadata[]>;
    put(name: string, base64: string): Promise<FileMetadata>;
    get(id: string): Promise<Blob>;
  };
  workspace(): Promise<Workspace>;
  members(): Promise<Array<{id: string; name: string; role: string}>>;
  emit(event: string, payload?: Record<string,unknown>): Promise<{queued: string; event: string}>;
  call(capability: string, payload?: Record<string,unknown>): Promise<unknown>;
  scheduleNotification(input: {title: string; body: string; runAt: string; idempotencyKey: string}): Promise<{task: Task}>;
  getTask(id: string): Promise<Task>;
  cancelTask(id: string): Promise<{cancelled: string}>;
  resize(height?: number): void;
  close(): void;
  navigate(to: string): void;
}
export function connect(options?: {platform?: string; code?: string}): Promise<Client>;
