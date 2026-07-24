type Observer<T> = {
  next?: (value: T) => void;
  error?: (err: Error) => void;
  complete?: () => void;
};

type Subscription = { unsubscribe: () => void };

export class CacheObservable<T> {
  constructor(private _subscribe: (observer: Observer<T>) => Subscription | (() => void)) {}

  subscribe(observerOrNext: Observer<T> | ((value: T) => void)): Subscription {
    const observer: Observer<T> =
      typeof observerOrNext === "function"
        ? { next: observerOrNext }
        : observerOrNext;

    const teardown = this._subscribe(observer);
    if (typeof teardown === "function") {
      return { unsubscribe: teardown };
    }
    return teardown;
  }
}

export type { Observer, Subscription };
