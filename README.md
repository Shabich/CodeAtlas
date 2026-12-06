# CodeGraph Atlas

Explore your codebase as a zoomable galaxy of nodes: dependency graph, call graph, impact analysis, unused code, test coverage and circular dependencies, built from a [CodeGraph](https://github.com/colbymchenry/codegraph) index.

Every directory, file and symbol is a node. Nodes orbit inside the node that contains them, so the structure of your project is readable at a glance, and zooming in opens a node into the files and symbols it contains.

![Map of a mobile app, with the details of the selected node](docs/map-mobile.png)

*A mobile app. The selected node (`employer`) is outlined, its links to the rest of the code are drawn as arcs, and the side panel lists its callers and callees.*

## Requirements

- VS Code 1.85 or later.
- A CodeGraph index in the workspace (a `.codegraph/codegraph.db` file). Create one with:

```sh
codegraph init
codegraph index
```

Atlas only reads the index. It never modifies your code or the database.

## Getting started

1. Open a workspace that contains a `.codegraph` folder.
2. Click the **Atlas** icon in the activity bar, or the **Atlas** entry in the status bar, or run **Atlas: Open map** from the command palette.
3. Scroll to zoom, drag to pan, and click a node to see what it is linked to.

If the workspace holds several indexes, **Atlas: Select project** picks the one to display. Turn on `codegraph.atlas.continents` to show all of them on one map.

## Reading the map

| What you see | What it means |
| --- | --- |
| Size of a node | Lines of code (or number of symbols, see `sizeMetric`) |
| Nesting | A node sits inside the directory or file that contains it |
| Color | The layer of the code: controller, service, module, model, dto, component, screen, other (click a layer in the legend to hide it) |
| Dashed orbit | A directory |
| Colored orbit | A file, tinted with its layer |
| Arcs | Dependencies (calls, references, instantiations, extends, implements) |

The map is stable: a node keeps the same place between two loads of the same index, so you can build a spatial memory of your project.

Zoom is semantic. Directories open into files, and files open into symbols, only when they are big enough on screen. The minimap in the corner shows where you are, and the breadcrumb at the top shows the path of what is at the center.

## Following the links

Click a node and everything else fades. What remains:

- the layer just below it (its direct children),
- the nodes linked to it on its own level, up to two links away. Links to the first neighbors are teal, links to their neighbors are violet.

Click a child to go one layer down, or a linked node to recenter on it. Click the selected node again, or press `Esc`, to show the whole map again. `Cmd`/`Ctrl` + click opens the code in the editor, and double-click zooms to a node.

## Views

The toolbar switches what the map highlights.

![Dependencies view](docs/dependencies.png)

*The Dependencies view: arcs show the links between directories, and hovering a node shows its number of symbols.*

| View | Highlights |
| --- | --- |
| **Map** | Layers, by color |
| **Impact** | Everything that depends on the selected node, up to 3 hops away. Use it before a refactor to see what could break. |
| **Coverage** | Code reached by tests (green) and code that is not (red). A symbol counts as covered when a test calls it, or calls something that calls it. |
| **Unused** | Functions, methods and classes that nothing calls. Tests, constructors and decorated symbols are left out. |
| **Cycles** | Files that take part in a circular dependency |
| **Hubs** | The most connected symbols, which are the riskiest to change |
| **Dependencies** | Dependencies between directories and files, with the number of links on each arc |

Other toolbar actions: **Fit** shows the whole map, **SVG** and **PNG** export what is on screen, and the search box finds a symbol by name or path.

## Commands

| Command | |
| --- | --- |
| `Atlas: Open map` | Opens the map |
| `Atlas: Select project` | Chooses the index to display |
| `Atlas: Locate this symbol` | Right-click in the editor: finds the symbol under the cursor on the map |

## Settings

| Setting | Default | |
| --- | --- | --- |
| `codegraph.atlas.sizeMetric` | `lines` | Size nodes by `lines` or `symbols` |
| `codegraph.atlas.maxArcs` | `50` | Maximum number of arcs drawn at once |
| `codegraph.atlas.exclude` | `[]` | Regular expressions: files whose path matches are left out |
| `codegraph.atlas.layerRules` | `[]` | Your own layer rules, checked first: `[{"layer": "service", "pattern": "regex on path"}]` |
| `codegraph.atlas.layerColors` | `{}` | Colors per layer, e.g. `{"service": "#3b82f6"}`. By default the layers use your theme's chart colors. |
| `codegraph.atlas.continents` | `false` | Show every detected index on one map |
| `codegraph.atlas.openOnStart` | `false` | Open the map when the workspace opens |
| `codegraph.atlas.autoReload` | `true` | Reload when the index changes, keeping zoom and selection |

Layers are deduced from your rules first, then from decorators, names (`*Controller`, `*Service`, `*Dto`...) and paths (`/screens/`, `*.module.ts`...). Anything else is `other`.

## Troubleshooting

- **"no .codegraph/codegraph.db found"**: run `codegraph init` then `codegraph index` at the root of your project.
- **The map is empty**: the index holds no symbols. Check that `codegraph index` finished, and that `codegraph.atlas.exclude` does not match everything.
- **The map does not follow my changes**: run `codegraph index` again. With `autoReload` on, the map refreshes by itself when the index changes.
- **Too many arcs**: lower `codegraph.atlas.maxArcs`, or select a node to see only its own links.

## Development

```sh
npm install
npm run build      # bundle the extension and the webview
npm run watch
npm test
npm run lint
npm run package    # build a .vsix
```

The extension host is in `src/` (reading the index, aggregation), and the map is drawn on a canvas in `media/main.ts`.

## License

MIT
