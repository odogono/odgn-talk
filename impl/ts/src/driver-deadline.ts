// Workers can move the next deadline without returning a Pump result.
type Driver = {
  ready: () => void;
  refresh: (at: bigint | undefined) => void;
};
const drivers = new WeakMap<object, Driver>();
export const registerDriver = (group: object, driver: Driver) =>
  drivers.set(group, driver);
export const refreshDeadline = (group: object, at: bigint | undefined) =>
  drivers.get(group)?.refresh(at);

// A reservation alone is idle. Once a scheduled Pump, timer or buffered
// input needs a turn, keep it scheduled until resolution without polling.
const reservations = new WeakMap<object, boolean>();
export const drivingPaused = (group: object) => reservations.has(group);
export const pumpDeferred = (group: object) => reservations.get(group) === true;
export const pauseDriving = (group: object) => reservations.set(group, false);
export const deferPump = (group: object) => {
  if (!drivingPaused(group)) {
    return false;
  }
  reservations.set(group, true);
  return true;
};
export const resumeDriving = (group: object) => {
  const pending = pumpDeferred(group);
  reservations.delete(group);
  if (pending) {
    drivers.get(group)?.ready();
  }
};
