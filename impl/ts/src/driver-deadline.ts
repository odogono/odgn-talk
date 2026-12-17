// Workers can move the next deadline without returning a Pump result.
const drivers = new WeakMap<object, (at: bigint | undefined) => void>();
export const registerDeadline = (
  group: object,
  update: (at: bigint | undefined) => void,
) => drivers.set(group, update);
export const refreshDeadline = (group: object, at: bigint | undefined) =>
  drivers.get(group)?.(at);
