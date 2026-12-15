# The Workshop stays in the site until another Host needs its parts

The NorthTalk Workshop ships its first release, the eight Lighthouse lessons, from `tooling/site` rather than from a separate package ([#2534](https://github.com/odogono/odgn-talk/issues/2534)). The [design brief](../design/northtalk-workshop.md#host-and-authoring-boundaries) aims at a dedicated Workshop application, but asked us to decide on a package only once its reusable parts were clear. They are not clear yet. The lesson loader, the Lighthouse scene binding, the runtime worker, saved drafts and the service worker each have exactly one consumer, the `/learn/` page. The lesson format knows a single scene. The Workshop already reuses its shared parts from their own packages: the TS Core, `@northtalk/editor` and Folio's Shared Link. A package now would fix a public interface around one building. The second building, with a town Host owning virtual time and routing messages between Script Groups, is likely to reshape the scene binding and the worker protocol.

## Considered Options

- **Extract `@northtalk/workshop` now:** separate versions and a cleaner boundary, but every lesson change would cross a package edge, and the interface would describe the Lighthouse rather than a town.
- **Move it to its own app beside Folio:** a separate build and deploy before anything needs one. The site already serves the Workshop at a stable path, offline, from the same Worker.

## Consequences

- The Workshop code stays under `tooling/site/src/workshop`, its lessons under `tooling/site/lessons`, and its checks run with the site tests in tooling CI.
- Revisit when the next building needs a town Host, or when another app, such as Folio or a classroom Host, wants the lesson loader or a scene. Extract what that consumer needs, not the whole Workshop.
- The guide-first layout is the only layout. The stage-first and panorama alternatives from the prototype are gone, along with their development switcher.
- `/learn/` is a released page. Search engines may index it, and the sitemap lists it.
