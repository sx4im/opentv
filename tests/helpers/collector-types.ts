export interface MockCollectorBatch {
  schema_version: number;
  spmA: string | number;
  batch: Array<{
    id: string;
    type: string;
    event?: string;
    identity?: {
      anonymous_id?: string | null;
      user_id?: string | null;
      session_id?: string | null;
      device_id?: string | null;
    };
    context?: {
      environment?: string;
      app_version?: string;
      sdk?: { name?: string; version?: string };
      page?: { path?: string; url?: string };
      attribution?: Record<string, unknown>;
    };
    properties?: Record<string, unknown>;
  }>;
}

export interface MockCollectorHandle {
  url: string;
  batches: MockCollectorBatch[];
  events: MockCollectorBatch['batch'];
  reset: () => void;
  close: () => Promise<void>;
}
