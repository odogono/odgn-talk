// The creative tool's page (#154): the Stack editor shell (#749) on the
// last Project used, autosaved in the browser with its Project list and
// earlier versions (#752), and the Code Browser.
import { coreVersions } from '@northtalk/ts';
import { pageAddOns, pageTrust } from './add-ons/page';
import { askToTrust } from './add-ons/trust-prompt';
import { browserChannel, browserLocks } from './edit-lock';
import { EXAMPLE_META } from './examples';
import { decodeImage } from './images';
import { mountMenus } from './menus';
import { mountOffline } from './offline';
import { openUrlOf, withoutOpenParam } from './open-url';
import { mountPlay } from './play-view';
import {
  openInitialProject,
  ProjectWorkspace,
  type InitialProject,
} from './project-workspace';
import { mountProjects } from './projects';
import { sharedLinkOf, withoutFragment } from './shared-link';
import { decodeSound } from './sounds';
import { mountStack } from './stack';
import { openProjectStorage, type ProjectStorage } from './storage';

const element = (id: string) => {
  const found = document.getElementById(id);
  if (!found) {
    throw new Error(`The page has no #${id}`);
  }
  return found;
};

// An Example Project's page, `/folio/<slug>/`, names it in a meta tag
// (ADR 0141). The address goes back to Folio's own before anything loads
// by a relative URL, so the page's workers resolve as usual, and so a
// reload opens the copy just made rather than another one.
const exampleSlug = document.querySelector<HTMLMetaElement>(
  `meta[name="${EXAMPLE_META}"]`,
)?.content;
if (exampleSlug) {
  history.replaceState(null, '', new URL('../', location.href));
}
// `?open=<url>` names any `.folio` file to open (#1677); the address
// drops it so a reload doesn't open another copy.
const openUrl = openUrlOf(location.href);
if (openUrl) {
  history.replaceState(null, '', withoutOpenParam(location.href));
}
// A Shared Link, `#p1.<payload>`, carries a whole Project (#1678); the
// address drops it for the same reason.
const sharedLink = sharedLinkOf(location.href);
if (sharedLink) {
  history.replaceState(null, '', withoutFragment(location.href));
}

element('core').textContent = `Core ${coreVersions.core}`;
mountMenus(`NorthTalk Core ${coreVersions.core}`);

// Opens storage and the last Project used, asks for its edit lock (another
// tab may hold it), then mounts the shell and the Project windows. When
// the browser won't keep data, editing still works in memory.
const boot = async (): Promise<void> => {
  let storage: ProjectStorage | undefined;
  let storageError: unknown;
  let initial: InitialProject;
  try {
    storage = await openProjectStorage(indexedDB);
    initial = await openInitialProject(storage);
  } catch (error) {
    storageError = error;
    storage = undefined;
    initial = await openInitialProject(undefined);
  }
  const workspace = new ProjectWorkspace({
    initial,
    storage,
    locks: browserLocks(),
    channel: browserChannel(),
    decodeImage,
    decodeSound,
    addOns: {
      askToTrust,
      loader: pageAddOns,
      trust: pageTrust,
    },
  });
  await workspace.start();
  const shell = mountStack(initial.project, {
    editor: workspace.editor,
    images: workspace.images,
    readOnly: workspace.readOnly.value,
  });
  mountPlay(shell);
  mountProjects({
    exampleSlug,
    openUrl,
    sharedLink,
    shell,
    storageError,
    workspace,
  });
  // Offline use and updates (#823): an update reload flushes autosave first.
  mountOffline({ flush: () => workspace.flush() });
};
void boot();
