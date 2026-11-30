// Serializes approved writes to one camera inside this server process, so two
// confirmed calls cannot both re-check the camera before either writes.
// Separate server processes (one per root) share no lock.
const tails = new Map<string, Promise<void>>();

export async function lockCamera(camera: string): Promise<() => void> {
  const previous = tails.get(camera) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>((resolve) => { release = resolve; });
  const tail = previous.then(() => mine);
  tails.set(camera, tail);
  await previous;
  return () => {
    release();
    if (tails.get(camera) === tail) tails.delete(camera);
  };
}
