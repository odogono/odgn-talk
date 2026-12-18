// Workers can move the next deadline without returning a Pump result.
const drivers = new WeakMap<object, (at: bigint | undefined) => void>();
export const registerDeadline = (
  group: object,
  update: (at: bigint | undefined) => void,
) => drivers.set(group, update);
export const refreshDeadline = (group: object, at: bigint | undefined) =>
  drivers.get(group)?.(at);

// A timer or a previously scheduled Pump can fire while a Host transaction
// holds the Group. Keep one wakeup without reading the Clock or polling.
const reservations = new WeakMap<object, { wake?: () => void }>();
export const drivingPaused = (group: object) => reservations.has(group);
export const pauseDriving = (group: object) => reservations.set(group, {});
export const deferPump = (group: object, wake: () => void) => {
  const held = reservations.get(group);
  if (!held) {
    return false;
  }
  held.wake = wake;
  return true;
};
export const resumeDriving = (group: object) => {
  const held = reservations.get(group);
  reservations.delete(group);
  held?.wake?.();
};
