const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { CachingRegistry } = require('../out/caching/CachingRegistry');
const { TemplateScanner } = require('../out/scanner/TemplateScanner');
const { YamlValidator } = require('../out/validation/YamlValidator');
const { TemplateExpander } = require('../out/templates/TemplateExpander');
const {
  collectScenarioInputs,
  generateDecisionPaths,
} = require('../out/decision/DecisionPathGenerator');
const { buildYamlStructure } = require('../out/tree/YamlStructure');
const {
  referenceDisplayLabels,
  referenceDisplayPath,
} = require('../out/tree/referencePath');
const yaml = require('yaml');
const {
  resolveTemplatePath,
  matchesGlob,
} = require('../out/utils/templateSecurity');

const pipelineRoot = path.resolve(__dirname, '..', 'test-data', 'pipelines');
const config = {
  maxDepth: 3,
  minDepth: 0,
  includePatterns: ['*.yml', '*.yaml'],
  excludePatterns: ['**/node_modules/**', '**/dist/**', '**/.git/**'],
};

test('suggests scenario values from Azure condition expressions', () => {
  const inputs = collectScenarioInputs([
    'parameters:',
    '  - name: environment',
    '    type: string',
    "    default: dev",
    "    values: [dev, test, prod]",
    'variables:',
    '  - name: Build.SourceBranch',
    "    value: refs/heads/main",
    'stages:',
    '  - stage: Deploy',
    "    condition: and(eq(parameters.environment, 'prod'), startsWith(variables['Build.SourceBranch'], 'refs/heads/release/'))",
  ].join('\n'));

  assert.equal(inputs.length, 2);
  const environment = inputs.find((input) => input.key === 'parameters.environment');
  assert.ok(environment.candidates.includes('dev'));
  assert.ok(environment.candidates.includes('test'));
  assert.ok(environment.candidates.includes('prod'));
  const branch = inputs.find((input) => input.key === 'variables.Build.SourceBranch');
  assert.ok(branch.candidates.includes('refs/heads/main'));
  assert.ok(branch.candidates.includes('refs/heads/release/'));
});

test('generates scenario-highlighted paths for stage, job, and step conditions', () => {
  const content = [
    'parameters:',
    '  - name: deploy',
    '    default: false',
    'stages:',
    '  - stage: Build',
    '    jobs:',
    '      - job: Deploy',
    '        condition: eq(parameters.deploy, true)',
    '        steps:',
    '          - script: echo deploy',
    '            condition: succeeded()',
    '  - stage: Release',
    "    condition: eq(variables['Build.SourceBranch'], 'main')",
  ].join('\n');
  const result = generateDecisionPaths(content, {
    'parameters.deploy': true,
    'variables.Build.SourceBranch': 'main',
  });

  assert.match(result.mermaid, /Run job #quot;Deploy#quot;/);
  assert.match(result.mermaid, /eq\(parameters\.deploy, true\)/);
  assert.match(result.mermaid, /eq\(variables\['Build\.SourceBranch'\], 'main'\)/);
  assert.equal(result.unresolvedConditions.length, 0);
  assert.match(result.mermaid, /linkStyle/);
});

test('keeps unknown Azure runtime expressions as unresolved branches', () => {
  const result = generateDecisionPaths(
    [
      'jobs:',
      '  - job: Dependent',
      "    condition: eq(dependencies.Build.result, 'Succeeded')",
    ].join('\n'),
    {}
  );

  assert.equal(result.unresolvedConditions.length, 1);
  assert.match(result.unresolvedConditions[0], /dependencies\.Build\.result/);
  assert.match(result.mermaid, /Yes/);
  assert.match(result.mermaid, /No/);
});

test('models Azure compile-time if and else branches', () => {
  const content = [
    'parameters:',
    '  - name: includeBuild',
    '    default: false',
    'stages:',
    '  - ${{ if eq(parameters.includeBuild, true) }}:',
    '      - stage: Build',
    '  - ${{ else }}:',
    '      - stage: SkipBuild',
  ].join('\n');
  const result = generateDecisionPaths(content, {
    'parameters.includeBuild': false,
  });

  assert.match(result.mermaid, /Stage: Build/);
  assert.match(result.mermaid, /Stage: SkipBuild/);
  assert.match(result.mermaid, /Include stage block/);
  assert.equal(result.unresolvedConditions.length, 0);
});

test('expands nested stage, job, and step templates with parameters', async (t) => {
  const fixtureRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ado-yaml-expand-'));
  t.after(() => fs.rm(fixtureRoot, { recursive: true, force: true }));

  const templatesDirectory = path.join(fixtureRoot, 'templates');
  await fs.mkdir(path.join(templatesDirectory, 'jobs'), { recursive: true });
  await fs.mkdir(path.join(templatesDirectory, 'steps'), { recursive: true });
  const pipeline = [
    'parameters:',
    '  - name: stageName',
    '    default: Build',
    'stages:',
    '  - template: templates/stages.yml',
    '    parameters:',
    '      stageName: ${{ parameters.stageName }}',
  ].join('\n');
  await fs.writeFile(
    path.join(templatesDirectory, 'stages.yml'),
    [
      'parameters:',
      '  - name: stageName',
      '    default: DefaultStage',
      'stages:',
      '  - stage: ${{ parameters.stageName }}',
      '    jobs:',
      '      - template: jobs/build.yml',
      '        parameters:',
      '          scriptText: echo from job',
    ].join('\n')
  );
  await fs.writeFile(
    path.join(templatesDirectory, 'jobs', 'build.yml'),
    [
      'parameters:',
      '  - name: scriptText',
      '    default: echo default',
      'jobs:',
      '  - job: BuildJob',
      '    steps:',
      '      - template: ../steps/commands.yml',
      '        parameters:',
      '          commands:',
      '            - script: ${{ parameters.scriptText }}',
      '            - script: echo from parameter list',
    ].join('\n')
  );
  await fs.writeFile(
    path.join(templatesDirectory, 'steps', 'commands.yml'),
    [
      'parameters:',
      '  - name: commands',
      '    type: stepList',
      '    default: []',
      'steps:',
      '  - ${{ parameters.commands }}',
      '  - script: echo from steps template',
    ].join('\n')
  );

  const result = await new TemplateExpander().expand(
    path.join(fixtureRoot, 'pipeline.yml'),
    pipeline
  );
  const expanded = yaml.parse(result);

  assert.equal(expanded.stages[0].stage, 'Build');
  assert.equal(expanded.stages[0].jobs[0].job, 'BuildJob');
  assert.deepEqual(
    expanded.stages[0].jobs[0].steps.map((step) => step.script),
    ['echo from job', 'echo from parameter list', 'echo from steps template']
  );
  assert.equal(result.includes('template:'), false);
});

test('rejects template parameter paths that escape the workspace', async (t) => {
  const fixtureRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ado-yaml-expand-security-'));
  t.after(() => fs.rm(fixtureRoot, { recursive: true, force: true }));

  const pipelinePath = path.join(fixtureRoot, 'pipeline.yml');
  const pipeline = [
    'steps:',
    '  - template: templates/wrapper.yml',
    '    parameters:',
    '      templatePath: ../../outside.yml',
  ].join('\n');
  await fs.mkdir(path.join(fixtureRoot, 'templates'));
  await fs.writeFile(
    path.join(fixtureRoot, 'templates', 'wrapper.yml'),
    [
      'parameters:',
      '  - name: templatePath',
      '    default: safe.yml',
      'steps:',
      '  - template: ${{ parameters.templatePath }}',
    ].join('\n')
  );

  await assert.rejects(
    new TemplateExpander().expand(pipelinePath, pipeline),
    /escapes the workspace/
  );
});

test('expands conditional template references from multi-document templates', async (t) => {
  const fixtureRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ado-yaml-expand-'));
  t.after(() => fs.rm(fixtureRoot, { recursive: true, force: true }));

  const pipelinePath = path.join(fixtureRoot, 'pipeline.yml');
  const pipeline = [
    'parameters:',
    '  - name: includeBuild',
    '    default: true',
    '---',
    'stages:',
    '  - ${{ if eq(parameters.includeBuild, true) }}:',
    '      - template: templates/build-stage.yml',
  ].join('\n');
  const templatesDirectory = path.join(fixtureRoot, 'templates');
  await fs.mkdir(templatesDirectory);
  await fs.writeFile(
    path.join(templatesDirectory, 'build-stage.yml'),
    [
      'parameters:',
      '  - name: stageName',
      '    default: Build',
      '---',
      'stages:',
      '  - stage: ${{ parameters.stageName }}',
      '    jobs:',
      '      - ${{ if eq(parameters.includeBuild, true) }}:',
      '          - template: build-job.yml',
      ].join('\n')
  );
  await fs.writeFile(
      path.join(templatesDirectory, 'build-job.yml'),
      [
        'jobs:',
        '  - job: Compile',
        '    steps:',
        '      - ${{ if eq(parameters.includeBuild, true) }}:',
        '          - template: build-steps.yml',
      ].join('\n')
  );
  await fs.writeFile(
    path.join(templatesDirectory, 'build-steps.yml'),
    'steps:\n  - script: echo compiled\n'
  );

  const expanded = await new TemplateExpander().expand(pipelinePath, pipeline);
  const expandedYaml = yaml.parse(expanded);
  const stage = expandedYaml.stages[0]['${{ if eq(parameters.includeBuild, true) }}'][0];
  assert.equal(stage.stage, 'Build');
  const job = stage.jobs[0]['${{ if eq(parameters.includeBuild, true) }}'][0];
  assert.equal(job.job, 'Compile');
  const step = job.steps[0]['${{ if eq(parameters.includeBuild, true) }}'][0];
  assert.equal(step.script, 'echo compiled');
  assert.equal(JSON.stringify(expandedYaml).includes('"template"'), false);
  const decisionPaths = generateDecisionPaths(expanded, {
    'parameters.includeBuild': true,
  });
  assert.match(decisionPaths.mermaid, /Stage: Build/);
  assert.equal(decisionPaths.unresolvedConditions.length, 0);
});

test('reports circular local template references while expanding', async (t) => {
  const fixtureRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ado-yaml-expand-'));
  t.after(() => fs.rm(fixtureRoot, { recursive: true, force: true }));

  const pipelinePath = path.join(fixtureRoot, 'pipeline.yml');
  const pipeline = 'steps:\n  - template: nested.yml\n';
  await fs.writeFile(pipelinePath, pipeline);
  await fs.writeFile(
    path.join(fixtureRoot, 'nested.yml'),
    'steps:\n  - template: pipeline.yml\n'
  );

  await assert.rejects(
    new TemplateExpander().expand(pipelinePath, pipeline),
    /Circular template reference/
  );
});

test('displays reference paths from their highest shared directory', () => {
  const root = path.join(os.tmpdir(), 'ado-yaml-reference-paths');
  const activePath = path.join(
    root,
    'pipelines',
    'common-pipeline-templates',
    'templatesLevelDown',
    'helloDown.yaml'
  );
  const targetPath = path.join(root, 'pipelines', 'otherTemplates', 'hello.yaml');

  assert.equal(
    referenceDisplayPath(activePath, targetPath),
    '../pipelines/otherTemplates/hello.yaml'
  );
});

test('disambiguates sibling template labels when filenames match', () => {
  const activePath = path.join('workspace', 'pipelines', 'main.yml');
  const targetPaths = [
    path.join('workspace', 'templates', 'build', 'shared.yml'),
    path.join('workspace', 'templates', 'release', 'shared.yml'),
  ];

  const labels = referenceDisplayLabels(activePath, targetPaths);

  assert.notEqual(labels[0], labels[1]);
  assert.ok(labels[0].includes('build'));
  assert.ok(labels[1].includes('release'));
});

test('scans nested template references and respects maxDepth', async (t) => {
  const cacheDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'ado-yaml-cache-'));
  t.after(() => fs.rm(cacheDirectory, { recursive: true, force: true }));

  const cache = new CachingRegistry(cacheDirectory, 100, true);
  const scanner = new TemplateScanner(cache, pipelineRoot);
  const result = await scanner.scan('deploy.yml', config);

  assert.equal(result.errors.length, 0);
  assert.equal(result.tree.tree.children.length, 1);
  assert.match(result.tree.tree.children[0].path, /deploy-template\.yml$/);
  assert.ok(result.tree.references.length >= 3);

  const shallowResult = await scanner.scan('deploy.yml', { ...config, maxDepth: 1 });
  assert.equal(shallowResult.tree.tree.children.length, 1);
  assert.equal(shallowResult.tree.tree.children[0].children.length, 0);
});

test('reports an error instead of loading YAML files larger than 5 MiB', async (t) => {
  const fixtureRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ado-yaml-large-'));
  const cacheDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'ado-yaml-cache-'));
  t.after(() => fs.rm(fixtureRoot, { recursive: true, force: true }));
  t.after(() => fs.rm(cacheDirectory, { recursive: true, force: true }));
  await fs.writeFile(
    path.join(fixtureRoot, 'large.yml'),
    Buffer.alloc(5 * 1024 * 1024 + 1, 0x20)
  );

  const result = await new TemplateScanner(
    new CachingRegistry(cacheDirectory, 100, true),
    fixtureRoot
  ).scan('large.yml', config);

  assert.match(result.errors[0].message, /exceeds the 5 MiB scan limit/);
});

test('expands extends templates into the pipeline root', async (t) => {
  const fixtureRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ado-yaml-extends-'));
  t.after(() => fs.rm(fixtureRoot, { recursive: true, force: true }));

  const templateDirectory = path.join(fixtureRoot, 'templates');
  await fs.mkdir(templateDirectory);
  const pipeline = [
    'extends:',
    '  template: templates/base.yml',
    '  parameters:',
    '    stageName: Compile',
    'variables:',
    '  pipelineOnly: enabled',
    'trigger: main',
  ].join('\n');
  await fs.writeFile(
    path.join(templateDirectory, 'base.yml'),
    [
      'parameters:',
      '  - name: stageName',
      '    default: Build',
      'variables:',
      '  templateOnly: enabled',
      'stages:',
      '  - stage: ${{ parameters.stageName }}',
    ].join('\n')
  );

  const expanded = yaml.parse(
    await new TemplateExpander().expand(
      path.join(fixtureRoot, 'pipeline.yml'),
      pipeline
    )
  );

  assert.equal(expanded.extends, undefined);
  assert.equal(expanded.parameters, undefined);
  assert.equal(expanded.stages[0].stage, 'Compile');
  assert.deepEqual(expanded.variables, {
    templateOnly: 'enabled',
    pipelineOnly: 'enabled',
  });
  assert.equal(expanded.trigger, 'main');
});

test('rejects oversized referenced templates during expansion', async (t) => {
  const fixtureRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ado-yaml-expand-large-'));
  t.after(() => fs.rm(fixtureRoot, { recursive: true, force: true }));
  await fs.writeFile(
    path.join(fixtureRoot, 'large.yml'),
    Buffer.alloc(5 * 1024 * 1024 + 1, 0x20)
  );

  await assert.rejects(
    new TemplateExpander().expand(
      path.join(fixtureRoot, 'pipeline.yml'),
      'steps:\n  - template: large.yml\n'
    ),
    /exceeds the 5 MiB scan limit/
  );
});

test('invalidates cached trees when a nested template changes', async (t) => {
  const fixtureRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ado-yaml-fixture-'));
  const cacheDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'ado-yaml-cache-'));
  t.after(() => fs.rm(fixtureRoot, { recursive: true, force: true }));
  t.after(() => fs.rm(cacheDirectory, { recursive: true, force: true }));

  const templatesDirectory = path.join(fixtureRoot, 'templates');
  await fs.mkdir(templatesDirectory);
  await fs.writeFile(
    path.join(fixtureRoot, 'main.yml'),
    'steps:\n  - template: templates/first.yml\n'
  );
  const firstTemplatePath = path.join(templatesDirectory, 'first.yml');
  await fs.writeFile(firstTemplatePath, 'steps:\n  - template: second.yml\n');
  await fs.writeFile(path.join(templatesDirectory, 'second.yml'), 'steps: []\n');
  await fs.writeFile(path.join(templatesDirectory, 'third.yml'), 'steps: []\n');

  const scanner = new TemplateScanner(
    new CachingRegistry(cacheDirectory, 100, true),
    fixtureRoot
  );
  const before = await scanner.scan('main.yml', { ...config, maxDepth: 2 });
  const cached = await scanner.scan('main.yml', { ...config, maxDepth: 2 });
  assert.strictEqual(cached.tree, before.tree);

  await fs.writeFile(firstTemplatePath, 'steps:\n  - template: third.yml\n');
  const future = new Date(Date.now() + 2000);
  await fs.utimes(firstTemplatePath, future, future);

  const after = await scanner.scan('main.yml', { ...config, maxDepth: 2 });
  assert.equal(
    after.tree.tree.children[0].children[0].path,
    path.join(templatesDirectory, 'third.yml')
  );
});

test('rebuilds cached trees when scan configuration changes', async (t) => {
  const cacheDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'ado-yaml-cache-'));
  t.after(() => fs.rm(cacheDirectory, { recursive: true, force: true }));

  const scanner = new TemplateScanner(
    new CachingRegistry(cacheDirectory, 100, true),
    pipelineRoot
  );
  const shallow = await scanner.scan('deploy.yml', { ...config, maxDepth: 1 });
  assert.equal(shallow.tree.tree.children[0].children.length, 0);

  const deep = await scanner.scan('deploy.yml', { ...config, maxDepth: 2 });
  assert.ok(deep.tree.tree.children[0].children.length > 0);
});

test('minDepth flattens shallower template nodes while retaining the root anchor', async (t) => {
  const fixtureRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ado-yaml-depth-'));
  const cacheDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'ado-yaml-cache-'));
  t.after(() => fs.rm(fixtureRoot, { recursive: true, force: true }));
  t.after(() => fs.rm(cacheDirectory, { recursive: true, force: true }));

  const templatesDirectory = path.join(fixtureRoot, 'templates');
  await fs.mkdir(templatesDirectory);
  await fs.writeFile(
    path.join(fixtureRoot, 'main.yml'),
    'steps:\n  - template: templates/first.yml\n'
  );
  await fs.writeFile(
    path.join(templatesDirectory, 'first.yml'),
    'steps:\n  - template: second.yml\n'
  );
  await fs.writeFile(
    path.join(templatesDirectory, 'second.yml'),
    'steps: []\n'
  );

  const scanner = new TemplateScanner(
    new CachingRegistry(cacheDirectory, 100, true),
    fixtureRoot
  );
  const result = await scanner.scan('main.yml', { ...config, minDepth: 2 });

  assert.equal(result.tree.tree.path, path.join(fixtureRoot, 'main.yml'));
  assert.equal(result.tree.tree.children.length, 1);
  assert.equal(result.tree.tree.children[0].path, path.join(templatesDirectory, 'second.yml'));
  assert.equal(result.tree.tree.children[0].depth, 2);
  assert.equal(result.tree.references.length, 2);
});

test('restores persisted file signatures and reuses a fresh scanner cache entry', async (t) => {
  const fixtureRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ado-yaml-fixture-'));
  const cacheDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'ado-yaml-cache-'));
  t.after(() => fs.rm(fixtureRoot, { recursive: true, force: true }));
  t.after(() => fs.rm(cacheDirectory, { recursive: true, force: true }));

  await fs.writeFile(
    path.join(fixtureRoot, 'main.yml'),
    'steps:\n  - template: child.yml\n'
  );
  await fs.writeFile(path.join(fixtureRoot, 'child.yml'), 'steps: []\n');

  const scanConfig = { ...config, maxDepth: 1 };
  const originalCache = new CachingRegistry(cacheDirectory, 100, true);
  await new TemplateScanner(originalCache, fixtureRoot).scan('main.yml', scanConfig);
  await originalCache.persist();

  const restoredCache = new CachingRegistry(cacheDirectory, 100, true);
  await restoredCache.restoreFromDisk();
  const restoredEntry = restoredCache.getEntry(path.join(fixtureRoot, 'main.yml'));
  assert.ok(restoredEntry.fileSignatures);
  assert.ok(restoredEntry.configurationSignature);

  const result = await new TemplateScanner(restoredCache, fixtureRoot).scan(
    'main.yml',
    scanConfig
  );
  assert.strictEqual(result.tree, restoredEntry.data);
});

test('finds file references in generic YAML without interpreting comments or expressions', async (t) => {
  const fixtureRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ado-yaml-refs-'));
  const cacheDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'ado-yaml-cache-'));
  t.after(() => fs.rm(fixtureRoot, { recursive: true, force: true }));
  t.after(() => fs.rm(cacheDirectory, { recursive: true, force: true }));

  const templatesDirectory = path.join(fixtureRoot, 'templates');
  await fs.mkdir(templatesDirectory);
  await fs.writeFile(
    path.join(fixtureRoot, 'main.yml'),
    '# template: missing.yml\nmetadata:\n  owner: team\nincludes:\n  - template: templates/child.yaml\n  - template: "${{ parameters.templatePath }}"\n'
  );
  await fs.writeFile(
    path.join(templatesDirectory, 'child.yaml'),
    'name: generic template\ncontent:\n  enabled: true\n'
  );

  const scanner = new TemplateScanner(
    new CachingRegistry(cacheDirectory, 100, true),
    fixtureRoot
  );
  const result = await scanner.scan('main.yml', { ...config, maxDepth: 1 });

  assert.equal(result.errors.length, 0);
  assert.equal(result.tree.references.length, 1);
  assert.equal(result.tree.references[0].path, path.join(templatesDirectory, 'child.yaml'));
});

test('does not descend past maxDepth while still finding local references', async (t) => {
  const cacheDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'ado-yaml-cache-'));
  t.after(() => fs.rm(cacheDirectory, { recursive: true, force: true }));

  const scanner = new TemplateScanner(
    new CachingRegistry(cacheDirectory, 100, true),
    pipelineRoot
  );
  const result = await scanner.scan('deploy.yml', { ...config, maxDepth: 3 });

  assert.equal(result.tree.tree.children[0].children[0].children[0].children.length, 0);
});

test('directory scan descends into nested pipeline folders', async (t) => {
  const cacheDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'ado-yaml-cache-'));
  t.after(() => fs.rm(cacheDirectory, { recursive: true, force: true }));

  const scanner = new TemplateScanner(
    new CachingRegistry(cacheDirectory, 100, true),
    pipelineRoot
  );
  const results = await scanner.scanDirectory(pipelineRoot, config);
  const scannedFiles = results.map((result) => path.basename(result.tree.root));

  assert.ok(scannedFiles.includes('build.yml'));
  assert.ok(scannedFiles.includes('deploy.yml'));
  assert.ok(scannedFiles.includes('hello.yaml'));
});

test('validates multi-document pipeline YAML without false parse errors', async () => {
  const content = await fs.readFile(path.join(pipelineRoot, 'deploy.yml'), 'utf8');
  const diagnostics = new YamlValidator().validate(content, 'deploy.yml');

  assert.equal(diagnostics.some((diagnostic) => diagnostic.code === 'PARSE_ERROR'), false);
});

test('accepts valid YAML without applying pipeline-specific schema rules', () => {
  const content = 'metadata:\n  owner: team\nvariables:\n  - name: 1\n    value: enabled\n';
  const diagnostics = new YamlValidator().validate(content, 'generic.yaml');

  assert.deepEqual(diagnostics, []);
});

test('builds a clickable YAML overview with optional conditions and parameters', () => {
  const content = [
    'parameters:',
    '  - name: region',
    "    displayName: 'Target region'",
    'variables:',
    '  buildMode: release',
    'schedules:',
    "  - cron: '0 0 * * *'",
    'trigger:',
    '  - main',
    'stages:',
    '  - stage: Build',
    "    displayName: 'Build stage'",
    '    condition: succeeded()',
    '    parameters:',
    '      pool: linux',
    '    jobs:',
    '      - job: Compile',
    "        displayName: 'Compile job'",
    '        condition: succeeded()',
    '        parameters:',
    '          retries: 2',
    '        steps:',
    '          - task: DownloadPipelineArtifact@2',
    "            displayName: 'Run tests'",
    '            condition: succeeded()',
    '            parameters:',
    '              timeout: 10',
  ].join('\n');

  const nodes = buildYamlStructure(content, {
    showConditions: true,
    showStageParameters: true,
    showJobParameters: true,
    showStepParameters: true,
  });
  const findNode = (items, id) => {
    for (const item of items) {
      if (item.id === id) return item;
      const found = findNode(item.children, id);
      if (found) return found;
    }
    return undefined;
  };

  assert.deepEqual(nodes.map((node) => node.label), [
    'PARAMETERS >',
    'VARIABLES >',
    'SCHEDULES >',
    'TRIGGER >',
    'STAGES >',
  ]);
  assert.equal(findNode(nodes, 'parameter-0').label, 'region');
  assert.equal(findNode(nodes, 'parameter-0').iconColor, 'foreground');
  assert.equal(findNode(nodes, 'variables').iconColor, 'foreground');
  assert.equal(findNode(nodes, 'variable-0').label, 'buildMode');
  assert.equal(
    findNode(nodes, 'variable-0').iconColor,
    findNode(nodes, 'parameter-0').iconColor
  );
  assert.equal(findNode(nodes, 'stage-0').label, 'Build stage');
  assert.equal(findNode(nodes, 'stage-0-condition').icon, 'question');
  assert.equal(
    findNode(nodes, 'stage-0-condition').iconColor,
    'testing.iconPassed'
  );
  assert.ok(findNode(nodes, 'stage-0-parameters'));
  assert.equal(findNode(nodes, 'stage-0-parameters').iconColor, 'foreground');
  assert.equal(findNode(nodes, 'stage-0-job-0').label, 'Compile job');
  assert.ok(findNode(nodes, 'stage-0-job-0-condition'));
  assert.ok(findNode(nodes, 'stage-0-job-0-parameters'));
  assert.equal(findNode(nodes, 'stage-0-job-0-steps-step-0').label, 'Run tests');
  assert.ok(findNode(nodes, 'stage-0-job-0').children.some((node) => node.label === 'Run tests'));
  assert.ok(findNode(nodes, 'stage-0-job-0-steps-step-0-condition'));
  assert.ok(findNode(nodes, 'stage-0-job-0-steps-step-0-parameters'));
  assert.ok(nodes.every((node) => node.label !== 'JOBS >'));
  assert.ok(
    findNode(nodes, 'stage-0-job-0').children.every((node) => node.label !== 'STEPS >')
  );
  assert.equal(content.slice(findNode(nodes, 'stage-0').offset).startsWith('stage: Build'), true);

  const hiddenDetails = buildYamlStructure(content, {
    showConditions: false,
    showStageParameters: false,
    showJobParameters: false,
    showStepParameters: false,
  });
  assert.equal(findNode(hiddenDetails, 'stage-0-condition'), undefined);
  assert.equal(findNode(hiddenDetails, 'stage-0-parameters'), undefined);
  assert.equal(findNode(hiddenDetails, 'stage-0-job-0-condition'), undefined);
  assert.equal(findNode(hiddenDetails, 'stage-0-job-0-steps-step-0-parameters'), undefined);
});

test('prefers explicit names and numbers duplicate step labels and task types', () => {
  const content = [
    'stages:',
    '  - stage: InternalStage',
    '    displayName: Stage display',
    '    jobs:',
    '      - job: InternalJob',
    '        displayName: Job display',
    '        steps:',
    '          - name: FirstNamedStep',
    '            displayName: Step display',
    '            pwsh: Write-Output first',
    '          - name: FirstNamedStep',
    '            displayName: Step display',
    '            pwsh: Write-Output second',
    '          - task: DownloadPipelineArtifact@2',
    '          - task: DownloadPipelineArtifact@2',
    '          - pwsh: Write-Output third',
    '          - pwsh: Write-Output fourth',
  ].join('\n');
  const nodes = buildYamlStructure(content, {
    showConditions: false,
    showStageParameters: false,
    showJobParameters: false,
    showStepParameters: false,
  });
  const findNode = (items, id) => {
    for (const item of items) {
      if (item.id === id) return item;
      const found = findNode(item.children, id);
      if (found) return found;
    }
    return undefined;
  };

  assert.equal(findNode(nodes, 'stage-0').label, 'Stage display');
  assert.equal(findNode(nodes, 'stage-0').icon, 'symbol-class');
  assert.equal(findNode(nodes, 'stage-0').iconColor, 'adoInspector.stageIconForeground');
  assert.equal(findNode(nodes, 'stage-0-job-0').label, 'Job display');
  assert.equal(findNode(nodes, 'stage-0-job-0').icon, 'symbol-method');
  assert.equal(findNode(nodes, 'stage-0-job-0').iconColor, 'adoInspector.jobIconForeground');
  assert.equal(
    findNode(nodes, 'stage-0-job-0-steps-step-0').label,
    'FirstNamedStep / Step display #1'
  );
  assert.equal(findNode(nodes, 'stage-0-job-0-steps-step-0').icon, 'symbol-event');
  assert.equal(
    findNode(nodes, 'stage-0-job-0-steps-step-0').iconColor,
    'adoInspector.stepIconForeground'
  );
  assert.equal(
    findNode(nodes, 'stage-0-job-0-steps-step-1').label,
    'FirstNamedStep / Step display #2'
  );
  assert.equal(findNode(nodes, 'stage-0-job-0-steps-step-2').label, '# DownloadPipelineArtifact@2 #1');
  assert.equal(findNode(nodes, 'stage-0-job-0-steps-step-3').label, '# DownloadPipelineArtifact@2 #2');
  assert.equal(findNode(nodes, 'stage-0-job-0-steps-step-4').label, 'pwsh #1');
  assert.equal(findNode(nodes, 'stage-0-job-0-steps-step-5').label, 'pwsh #2');
});

test('includes structure from every YAML document without displaying document separators', () => {
  const content = 'parameters:\n  - name: first\n---\nstages:\n  - stage: Second\n';
  const nodes = buildYamlStructure(content, {
    showConditions: false,
    showStageParameters: false,
    showJobParameters: false,
    showStepParameters: false,
  });

  assert.deepEqual(nodes.map((node) => node.label), ['PARAMETERS >', 'STAGES >']);
  assert.equal(nodes[0].children[0].label, 'first');
  assert.equal(nodes[1].children[0].label, 'Second');
  assert.notEqual(nodes[0].id, nodes[1].id);
});

test('constrains template paths to the workspace root', async (t) => {
  const fixtureRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ado-yaml-security-'));
  t.after(() => fs.rm(fixtureRoot, { recursive: true, force: true }));
  const sourceFile = path.join(fixtureRoot, 'pipelines', 'main.yml');

  assert.equal(
    resolveTemplatePath('/templates/job.yml', sourceFile, fixtureRoot),
    path.join(fixtureRoot, 'templates', 'job.yml')
  );
  assert.throws(
    () => resolveTemplatePath('../../outside.yml', sourceFile, fixtureRoot),
    /escapes the workspace/
  );
});

test('rejects template symlinks that point outside the workspace', async (t) => {
  const fixtureRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ado-yaml-symlink-'));
  const outsideRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ado-yaml-outside-'));
  t.after(() => fs.rm(fixtureRoot, { recursive: true, force: true }));
  t.after(() => fs.rm(outsideRoot, { recursive: true, force: true }));

  const outsideFile = path.join(outsideRoot, 'secret.yml');
  await fs.writeFile(outsideFile, 'steps:\n  - script: echo secret\n');

  const templatesDirectory = path.join(fixtureRoot, 'templates');
  await fs.mkdir(templatesDirectory);
  const symlinkPath = path.join(templatesDirectory, 'secret.yml');
  try {
    await fs.symlink(outsideFile, symlinkPath, 'file');
  } catch (error) {
    if (error && ['EPERM', 'EACCES'].includes(error.code)) {
      t.skip('Symlinks are not permitted in this environment');
      return;
    }
    throw error;
  }

  assert.throws(
    () => resolveTemplatePath(
      'templates/secret.yml',
      path.join(fixtureRoot, 'pipeline.yml'),
      fixtureRoot
    ),
    /escapes the workspace/
  );

  const pipelinePath = path.join(fixtureRoot, 'pipeline.yml');
  await fs.writeFile(pipelinePath, 'steps:\n  - template: templates/secret.yml\n');
  const cacheDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'ado-yaml-cache-'));
  t.after(() => fs.rm(cacheDirectory, { recursive: true, force: true }));
  const result = await new TemplateScanner(
    new CachingRegistry(cacheDirectory, 100, true),
    fixtureRoot
  ).scan('pipeline.yml', config);
  assert.match(result.errors[0].message, /escapes the workspace/);
});

test('matches include and exclude settings with bounded glob matching', () => {
  assert.equal(matchesGlob('nested/build.yml', '*.yml'), false);
  assert.equal(matchesGlob('build.yml', '*.yml'), true);
  assert.equal(matchesGlob('nested/build.yml', '**/node_modules/**'), false);
  assert.equal(matchesGlob('nested/node_modules/build.yml', '**/node_modules/**'), true);
  assert.equal(matchesGlob(Array(50).fill('nested').join('/'), '**'), true);
  assert.equal(matchesGlob(Array(51).fill('nested').join('/'), '**'), false);
  assert.equal(matchesGlob('a'.repeat(2048), '*'), true);
  assert.equal(matchesGlob('😀.yml', '😀.yml'), true);
});

test('rejects a filesystem root as the cache directory', () => {
  assert.throws(
    () => new CachingRegistry(path.parse(process.cwd()).root, 10, true),
    /filesystem root/
  );
});

test('labels stage, job, and step template references by filename with a distinct icon', () => {
  const content = [
    'stages:',
    '  - template: stages/deploy-stage.yml',
    "  - ${{ if eq(parameters.environment, 'production') }}:",
    '      - template: stages/conditional-stage.yml',
    'jobs:',
    '  - template: jobs/deploy-job.yml',
    'steps:',
    '  - template: steps/deploy-steps.yml',
  ].join('\n');
  const nodes = buildYamlStructure(content, {
    showConditions: false,
    showStageParameters: false,
    showJobParameters: false,
    showStepParameters: false,
  });
  const templateNodes = nodes.flatMap((section) => section.children);

  assert.deepEqual(templateNodes.map(({ label }) => label), [
    'deploy-stage.yml',
    'conditional-stage.yml',
    'deploy-job.yml',
    'deploy-steps.yml',
  ]);
  assert.deepEqual(templateNodes.map(({ icon }) => icon), [
    'symbol-interface',
    'symbol-interface',
    'symbol-function',
    'symbol-operator',
  ]);
  assert.deepEqual(templateNodes.map(({ iconColor }) => iconColor), [
    'adoInspector.stageTemplateIconForeground',
    'adoInspector.stageTemplateIconForeground',
    'adoInspector.jobTemplateIconForeground',
    'adoInspector.stepTemplateIconForeground',
  ]);
  assert.equal(
    templateNodes[1].offset,
    content.indexOf('template: stages/conditional-stage.yml')
  );
});

test('bounds template expansion and rejects cyclic YAML aliases', async (t) => {
  const fixtureRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ado-yaml-cycle-'));
  t.after(() => fs.rm(fixtureRoot, { recursive: true, force: true }));

  await assert.rejects(
    new TemplateExpander().expand(
      path.join(fixtureRoot, 'pipeline.yml'),
      'steps: &steps\n  - script: echo safe\n  - *steps\n'
    ),
    /Cyclic YAML aliases/
  );

  const repeatedParameter = Array(1_000).fill('${{ parameters.payload }}').join('');
  const content = [
    'parameters:',
    '  - name: payload',
    `    default: "${'x'.repeat(6_000)}"`,
    'steps:',
    `  - script: "${repeatedParameter}"`,
  ].join('\n');
  await assert.rejects(
    new TemplateExpander().expand(path.join(fixtureRoot, 'large.yml'), content),
    /expansion budget/
  );
});

test('handles cyclic YAML aliases while scanning references and decision inputs', async (t) => {
  const fixtureRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ado-yaml-cycle-'));
  const cacheDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'ado-yaml-cache-'));
  t.after(() => fs.rm(fixtureRoot, { recursive: true, force: true }));
  t.after(() => fs.rm(cacheDirectory, { recursive: true, force: true }));

  const content = [
    'steps: &steps',
    '  - script: echo safe',
    '  - *steps',
  ].join('\n');
  await fs.writeFile(path.join(fixtureRoot, 'main.yml'), content);
  const result = await new TemplateScanner(
    new CachingRegistry(cacheDirectory, 100, true),
    fixtureRoot
  ).scan('main.yml', config);
  assert.equal(result.errors.length, 0);
  assert.deepEqual(result.tree.references, []);
  assert.deepEqual(collectScenarioInputs(content), []);
});

test('applies include patterns relative to the scan root and reports directory errors', async (t) => {
  const fixtureRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ado-yaml-directory-'));
  const cacheDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'ado-yaml-cache-'));
  t.after(() => fs.rm(fixtureRoot, { recursive: true, force: true }));
  t.after(() => fs.rm(cacheDirectory, { recursive: true, force: true }));

  await fs.mkdir(path.join(fixtureRoot, 'nested'), { recursive: true });
  await fs.writeFile(path.join(fixtureRoot, 'nested', 'include.yml'), 'steps: []\n');
  await fs.writeFile(path.join(fixtureRoot, 'nested', 'ignore.yml'), 'steps: []\n');
  const scanner = new TemplateScanner(
    new CachingRegistry(cacheDirectory, 100, true),
    fixtureRoot
  );
  const results = await scanner.scanDirectory(fixtureRoot, {
    ...config,
    includePatterns: ['nested/include.yml'],
  });
  assert.deepEqual(
    results.map((result) => path.basename(result.tree.root)),
    ['include.yml']
  );

  const missingDirectory = await scanner.scanDirectory(
    path.join(fixtureRoot, 'missing'),
    config
  );
  assert.match(missingDirectory[0].errors[0].message, /Failed to scan directory/);
});

test('rejects oversized open YAML buffers before parsing', () => {
  const diagnostics = new YamlValidator().validate(
    `steps: []\n#${'x'.repeat(5 * 1024 * 1024)}`,
    'large.yml'
  );
  assert.equal(diagnostics.length, 1);
  assert.equal(diagnostics[0].code, 'FILE_TOO_LARGE');
});

test('ignores malformed cache trees during restore', async (t) => {
  const cacheDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'ado-yaml-cache-'));
  t.after(() => fs.rm(cacheDirectory, { recursive: true, force: true }));
  await fs.writeFile(
    path.join(cacheDirectory, 'ado-cache.json'),
    JSON.stringify([{
      fileUri: 'pipeline.yml',
      data: {
        root: 'pipeline.yml',
        tree: {
          path: 'pipeline.yml',
          depth: 0,
          isRoot: true,
          children: 'invalid',
          parameters: null,
          referencedLine: 0,
        },
        references: [],
        errors: [],
      },
      timestamp: Date.now(),
    }])
  );

  const cache = new CachingRegistry(cacheDirectory, 10, true);
  await cache.restoreFromDisk();
  assert.equal(cache.size(), 0);
});

test('does not load persistent cache files larger than 16 MiB', async (t) => {
  const cacheDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'ado-yaml-cache-'));
  t.after(() => fs.rm(cacheDirectory, { recursive: true, force: true }));
  const cacheFile = path.join(cacheDirectory, 'ado-cache.json');
  await fs.writeFile(cacheFile, '');
  await fs.truncate(cacheFile, 16 * 1024 * 1024 + 1);

  const cache = new CachingRegistry(cacheDirectory, 10, true);
  await cache.restoreFromDisk();
  assert.equal(cache.size(), 0);
});
