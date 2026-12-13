export function createSingleFlight<Key, Value>() {
  const inFlight = new Map<Key, Promise<Value>>();

  return async (key: Key, operation: () => Promise<Value>): Promise<Value> => {
    const existing = inFlight.get(key);
    if (existing) return existing;

    const pending = operation();
    inFlight.set(key, pending);
    const clear = () => {
      if (inFlight.get(key) === pending) inFlight.delete(key);
    };
    pending.then(clear, clear);
    return pending;
  };
}
