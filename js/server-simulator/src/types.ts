/** Configuration for simulated latency. */
export interface LatencyConfig {
  /** Fixed delay in ms (mutually exclusive with min/max). */
  fixedMs?: number;
  /** Minimum random delay in ms. */
  minMs?: number;
  /** Maximum random delay in ms. */
  maxMs?: number;
}

/** Configuration for bandwidth throttling. */
export interface ThrottleConfig {
  /** Bytes per second. */
  bytesPerSecond: number;
  /** Chunk size in bytes for streaming (default 16384). */
  chunkSize?: number;
}

/** Configuration for response headers. */
export interface HeadersConfig {
  cacheControl?: string;
  etag?: string | boolean;
  contentType?: string;
  acceptRanges?: boolean;
  customHeaders?: Record<string, string>;
}

/** Error simulation configuration. */
export interface ErrorConfig {
  /** Probability of a 503 error (0-1). */
  rate503?: number;
  /** Probability of a timeout. */
  timeoutRate?: number;
  /** Timeout duration in ms. */
  timeoutMs?: number;
  /** Probability of a dropped connection (mid-stream). */
  dropRate?: number;
  /** Forced status code to always return. */
  forceStatus?: number;
}

/** Signed URL configuration. */
export interface SignedUrlConfig {
  /** Signing secret/key. */
  secret: string;
  /** TTL in seconds for generated signed URLs. */
  ttlSeconds?: number;
  /** Query parameter name for the signature (default "sig"). */
  signatureParam?: string;
  /** Query parameter name for the expiry timestamp (default "exp"). */
  expiryParam?: string;
}

/** Configuration for a simulated asset. */
export interface AssetConfig {
  /** Asset path/key (e.g., "/media/video.mp4"). */
  path: string;
  /** Total size in bytes. */
  size: number;
  /** Content type. */
  contentType?: string;
  /** Custom body generator — if omitted, generates deterministic binary filler. */
  body?: () => ArrayBuffer;
}

/** Full simulator configuration. */
export interface SimulatorConfig {
  assets?: AssetConfig[];
  latency?: LatencyConfig;
  throttle?: ThrottleConfig;
  headers?: HeadersConfig;
  errors?: ErrorConfig;
  signedUrl?: SignedUrlConfig;
}

/** Simplified request input. */
export interface SimRequest {
  url: string;
  method?: string;
  headers?: Record<string, string>;
}

/** Simplified response output. */
export interface SimResponse {
  status: number;
  headers: Record<string, string>;
  body: ArrayBuffer | ReadableStream<Uint8Array> | null;
}
