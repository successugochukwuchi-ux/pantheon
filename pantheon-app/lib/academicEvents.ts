type AcademicUpdateListener = () => void;

const listeners = new Set<AcademicUpdateListener>();

export function onAcademicDataUpdated(cb: AcademicUpdateListener): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

export function emitAcademicDataUpdated(): void {
  for (const cb of Array.from(listeners)) {
    try {
      cb();
    } catch {}
  }
}
