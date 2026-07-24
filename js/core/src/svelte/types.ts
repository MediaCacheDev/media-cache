export interface Readable<T> {
  subscribe(run: (value: T) => void): () => void;
}
