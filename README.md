# Azure DevOps YAML Inspector

A VS Code extension for inspecting Azure DevOps YAML pipelines. It validates YAML, expands local templates, and links pipeline elements to their source. It does not modify pipeline files.

## Features

- **YAML Structure:** Browse parameters, variables, schedules, triggers, stages, jobs, and steps. Select an item to open its source.
- **Template Explorer:** Browse local templates referenced by the active file and files that reference it.
- **Template expansion:** Open an editable, unsaved YAML document with local templates inlined. Simple parameter references are substituted; compile-time `if` and `each` expressions remain unchanged.
- **Decision paths:** Simulate conditions using parameter and variable values. Select blocks to find activating values, or Ctrl-click to combine routes for multiple blocks. Unresolved conditions show both branches. Source links open the original YAML, including template locations.
- **YAML Controls:** Fold or unfold YAML, control the structure tree, validate syntax, expand templates, and show or hide conditions and parameters.

YAML validation checks syntax only; it does not validate Azure DevOps schemas or service-specific behavior. Decision paths cannot determine runtime state, service dependencies, or cancellation. Consecutive unconditional steps are grouped.

## Limits

- Files read from disk for scanning or template expansion: 5 MiB.
- Template expansion: 5 MiB; persistent cache: 16 MiB.
- Directory scans: 20,000 entries and 50 nested directories.
- Each template graph: 5,000 files, 50,000 references, and 100,000 YAML nodes per file.

Scan and expansion failures are reported. Eligible files are scanned with bounded concurrency.

## Development

Requires Node.js 22 and npm. Install dependencies and build:

```bash
npm ci
npm run compile
```

To run the extension, open the repository in VS Code and press `F5`. For WSL setup, see [WSL_SETUP.md](WSL_SETUP.md).

Run tests with `npm test` and lint with `npm run lint`. Sample pipelines are in `test-data/pipelines/`.

The YAML Inspector and YAML Controls panels open on startup by default. Set `adoInspector.showPanel` to `false` to disable this. Configure optional tree details with `adoInspector.showConditions`, `adoInspector.showStageParameters`, `adoInspector.showJobParameters`, and `adoInspector.showStepParameters`. Override icon colors through `workbench.colorCustomizations` using the `adoInspector.*IconForeground` entries.

## License

MIT. See [LICENSE](LICENSE).
