// Dedicated page without main.js: the Project the page opens with loads the
// Add-ons it lists, so a reload keeps Music's synth (#2040).
import {
  INSTRUMENTS_REF,
  synthInstrument,
} from '../src/add-ons/instruments/ids';
import { pageAddOns, pageTrust } from '../src/add-ons/page';
import { askToTrust } from '../src/add-ons/trust-prompt';
import { decodeImage } from '../src/images';
import { INSTRUMENT_KINDS } from '../src/instruments/registry';
import { createProject } from '../src/model';
import { ProjectWorkspace } from '../src/project-workspace';
import { mountProjects } from '../src/projects';
import { decodeSound } from '../src/sounds';
import { mountStack } from '../src/stack';
import { openProjectStorage } from '../src/storage';

const until = async (check: () => boolean, message: string) => {
  for (let i = 0; i < 100; i++) {
    if (check()) {
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  throw new Error(message);
};

export const runBrowserTests = async () => {
  const results: { error?: string; name: string; passed: boolean }[] = [];
  const storage = await openProjectStorage(indexedDB);
  const project = createProject(`Startup Add-ons check ${Date.now()}`);
  project.addOns = [INSTRUMENTS_REF];
  const bass = synthInstrument('bass');
  project.instruments.push(bass);
  const record = await storage.saveProject(undefined, project);
  const workspace = new ProjectWorkspace({
    initial: { id: record.id, migrated: false, project, record },
    storage,
    decodeImage,
    decodeSound,
    addOns: {
      askToTrust,
      loader: pageAddOns,
      trust: pageTrust,
    },
  });
  try {
    await workspace.start();
    const shell = mountStack(project, {
      editor: workspace.editor,
      images: workspace.images,
      readOnly: workspace.readOnly.value,
    });
    mountProjects({ shell, workspace });
    await until(
      () => INSTRUMENT_KINDS.has(bass.kind),
      'The synth kind did not load',
    );
    await until(
      () =>
        !document
          .getElementById('info')!
          .textContent!.includes('Add-on not loaded'),
      'Info still says the Add-on is not loaded',
    );
    if (shell.editor.canUndo) {
      throw new Error('Loading the Add-ons left an undo step');
    }
    results.push({
      name: 'the opening Project loads its Add-ons',
      passed: true,
    });
  } catch (error) {
    results.push({
      name: 'the opening Project loads its Add-ons',
      passed: false,
      error: String(error),
    });
  } finally {
    workspace.dispose();
    await storage.deleteProject(record.id);
  }
  return results;
};
