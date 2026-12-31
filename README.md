# Azure DevOps YAML Inspector

A VS Code extension in development for navigating and validating Azure DevOps YAML pipelines. It is intended to work alongside VS Code's regular YAML editor and never modify pipeline files.

## Development in WSL

This repository uses Node.js 22 LTS through `nvm` and npm. From Ubuntu WSL, run:

```bash
cd /mnt/e/git/VS-extention
chmod +x setup-wsl.sh
./setup-wsl.sh
```

The setup script installs Node.js 22 for the WSL user and installs dependencies with `npm ci` when a lockfile is present. It does not install VS Code or require root access. Open the WSL folder in VS Code with `code .`, then press `F5` to launch the Extension Development Host.

For manual setup and troubleshooting, see `WSL_SETUP.md` in the workspace.

## Build

```bash
npm run compile
```

## YAML Inspector and YAML Controls

The **YAML Inspector** side bar contains a **Template Explorer** view for navigating
the active file's template references and a **YAML Structure** view showing its
parameters, variables, schedules, triggers, stages, jobs, and steps. Select an
item to jump to its source location. The expandable **Template references**
group lists local files referenced by the active file and files that reference it.

The **YAML Controls** panel provides **Collapse YAML** and **Expand YAML** to
fold or unfold the active editor, **Collapse Structure Tree** and
**Expand Structure Tree** to control the outline, **Validate YAML** to
refresh diagnostics, and **Expand Templates** to open a new unsaved YAML
document with local templates recursively inlined as a unified pipeline. Use
its Show/Hide actions to toggle conditions and stage,
job, and step parameters in the structure tree. The **Expand Templates** action
in the YAML Controls panel (also available from the YAML Structure toolbar)
opens an editable, unsaved YAML document with local templates recursively
inlined. Simple template
parameter references are substituted; compile-time `if` and `each` expressions
remain unchanged. The source pipeline and templates are not modified.
YAML files read from disk for scanning or referenced-template expansion are
limited to 5 MiB; larger files and open editor buffers produce an explicit
error and are not parsed. Template expansion and persistent cache data are
bounded to 5 MiB and 16 MiB respectively. Directory scans are limited to
20,000 entries and 50 nested directories. Each template graph is limited to
5,000 files, 50,000 references, and 100,000 YAML nodes per file; scan failures
are reported. Eligible files are scanned with bounded concurrency.
**Validate YAML** performs syntax-only YAML validation; it does not apply an
Azure DevOps pipeline schema or validate service-specific pipeline semantics.
Use **Generate Decision Paths** to simulate the conditions in either a pipeline
or an already-expanded YAML document. Its interactive diagram exposes parameter
and variable values found in condition expressions; select several candidate
values to see the union of their covered routes. Click a block to find values
that activate it, or Ctrl-click blocks to add alternatives that activate each
selected block; the diagram combines their routes rather than requiring one
route to pass through every block. Blocks that cannot be activated by available
values are reported in red; unresolved conditions remain yellow. A block's
upper-right arrow opens its original YAML source,
including the exact condition or template location rather than the generated
expansion. The legend explains node and route markings; consecutive actions are
grouped into one block until a condition or branch. Status functions are
simulated assuming previous work succeeded; actual Azure dependency and
cancellation state cannot be inferred locally.
Optional conditions and stage, job, and step parameters
can be enabled with the `adoInspector.showConditions`,
`adoInspector.showStageParameters`, `adoInspector.showJobParameters`, and
`adoInspector.showStepParameters` settings.
The YAML Inspector side bar and YAML Controls panel open when VS Code starts
by default. Disable `adoInspector.showPanel` to turn off this behavior.

Stage, job, and step icons use distinct colors for concrete entries and
templates. Their colors can be overridden with the corresponding
`adoInspector.*IconForeground` entries in `workbench.colorCustomizations`.

## Test data

Sample Azure DevOps pipeline YAML is under `test-data/pipelines/`.

## License

This project is licensed under the MIT License. See [LICENSE](LICENSE).
