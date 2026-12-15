// Registers the Workshop's service worker (sw.ts) in a built site and
// offers its updates (#2533). A newer build waits until the learner
// reloads, so an open page never mixes its lessons with another build's
// runtime worker. Drafts are saved as they change, so reloading keeps them.
import { SKIP_WAITING } from './sw';

/** Says an update is ready. `apply` reloads into it. */
export type Offer = (message: string, apply: () => void) => void;

const reload = () => location.reload();

export const registerOffline = async (offer: Offer) => {
  if (!('serviceWorker' in navigator)) {
    return;
  }
  const container = navigator.serviceWorker;
  // A first install controls nothing, so a later change of controller
  // means another tab moved this browser to a newer build.
  const hadController = Boolean(container.controller);
  let applying = false;
  container.addEventListener('controllerchange', () => {
    if (applying) {
      reload();
    } else if (hadController) {
      offer('The Workshop was updated in another tab.', reload);
    }
  });
  let registration: ServiceWorkerRegistration;
  try {
    registration = await container.register('/learn/sw.js', {
      scope: '/learn/',
    });
  } catch {
    return;
  }
  const waiting = (worker: ServiceWorker | null) => {
    if (!worker || !container.controller) {
      return;
    }
    offer('An updated Workshop is ready.', () => {
      applying = true;
      (registration.waiting ?? worker).postMessage({ type: SKIP_WAITING });
    });
  };
  waiting(registration.waiting);
  registration.addEventListener('updatefound', () => {
    const installing = registration.installing;
    installing?.addEventListener('statechange', () => {
      if (installing.state === 'installed') {
        waiting(installing);
      }
    });
  });
};
