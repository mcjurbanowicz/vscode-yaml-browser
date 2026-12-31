import * as vscode from 'vscode';
import { randomBytes } from 'crypto';
import {
  DecisionPathPanelRequest,
  DecisionPathPanelState,
  ScenarioInput,
  SourceLocation,
} from './DecisionPathGenerator';

export function showDecisionPathPanel(
  title: string,
  inputs: ScenarioInput[],
  initialState: DecisionPathPanelState,
  update: (request: DecisionPathPanelRequest) => DecisionPathPanelState,
  navigate: (locations: SourceLocation[]) => Promise<void>
): void {
  const panel = vscode.window.createWebviewPanel(
    'adoInspector.decisionPath',
    title,
    vscode.ViewColumn.Beside,
    { enableScripts: true }
  );
  const nonce = createNonce();
  panel.webview.html = renderPanel(panel.webview, nonce, inputs, initialState);
  panel.webview.onDidReceiveMessage(async (message: unknown) => {
    if (!message || typeof message !== 'object') {
      return;
    }
    const request = message as {
      type?: unknown;
      locations?: unknown;
      variants?: unknown;
      selectedNodeIds?: unknown;
    };
    if (request.type === 'navigate') {
      if (!Array.isArray(request.locations) || request.locations.length === 0 ||
        request.locations.length > 50) {
        return;
      }
      const locations: SourceLocation[] = [];
      for (const candidate of request.locations) {
        if (!candidate || typeof candidate !== 'object') {
          return;
        }
        const location = candidate as {
          label?: unknown;
          range?: { start?: unknown; end?: unknown; sourcePath?: unknown };
        };
        const range = location.range;
        if (typeof location.label !== 'string' || !range ||
          typeof range.start !== 'number' || typeof range.end !== 'number' ||
          range.start < 0 || range.end < range.start ||
          (range.sourcePath !== undefined && typeof range.sourcePath !== 'string')) {
          return;
        }
        locations.push({
          label: location.label,
          range: {
            start: range.start,
            end: range.end,
            sourcePath: range.sourcePath as string | undefined,
          },
        });
      }
      try {
        await navigate(locations);
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        void panel.webview.postMessage({ type: 'error', message: errorMessage });
      }
      return;
    }
    const rawVariants = request.variants;
    const rawSelectedNodeIds = request.selectedNodeIds;
    if ((request.type !== 'update' && request.type !== 'selectNodes') ||
      !rawVariants || typeof rawVariants !== 'object' || Array.isArray(rawVariants) ||
      !Array.isArray(rawSelectedNodeIds) || rawSelectedNodeIds.length > 100) {
      return;
    }
    const selectedNodeIds = rawSelectedNodeIds.filter(
      (id): id is string => typeof id === 'string'
    );
    if (selectedNodeIds.length !== rawSelectedNodeIds.length) {
      return;
    }
    const variants: Record<string, unknown[]> = {};
    for (const [key, values] of Object.entries(rawVariants)) {
      if (!Array.isArray(values)) {
        return;
      }
      variants[key] = values;
    }
    try {
      void panel.webview.postMessage({
        type: 'state',
        state: update({
          type: request.type,
          variants,
          selectedNodeIds,
        }),
      });
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      void panel.webview.postMessage({ type: 'error', message: errorMessage });
    }
  });
}

function renderPanel(
  webview: vscode.Webview,
  nonce: string,
  inputs: ScenarioInput[],
  initialState: DecisionPathPanelState
): string {
  const serializedInputs = JSON.stringify(inputs).replace(/</g, '\\u003c');
  const serializedState = JSON.stringify(initialState).replace(/</g, '\\u003c');
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';">
  <title>Interactive decision path</title>
  <style>
    :root { color-scheme: light dark; }
    body { color: var(--vscode-foreground); background: var(--vscode-editor-background); font: var(--vscode-font-size) var(--vscode-font-family); margin: 0; padding: 18px 22px; }
    h1 { font-size: 1.35em; margin: 0 0 6px; }
    .intro, .note { color: var(--vscode-descriptionForeground); }
    .controls { display: grid; grid-template-columns: repeat(auto-fit, minmax(230px, 1fr)); gap: 12px; margin: 18px 0; }
    .input-card { border: 1px solid var(--vscode-panel-border); border-radius: 6px; padding: 10px; min-width: 0; }
    .input-card label { display: block; font-weight: 600; margin-bottom: 8px; }
    .input-card label span { color: var(--vscode-descriptionForeground); font-weight: normal; }
    .variant-options { display: grid; gap: 5px; max-height: 170px; overflow: auto; margin: 8px 0; }
    .variant-option { display: flex !important; align-items: flex-start; gap: 7px; font-weight: normal !important; margin: 0 !important; }
    .variant-option input { width: auto; margin: 2px 0 0; }
    .custom-value { display: flex; gap: 6px; }
    .custom-value input { min-width: 0; flex: 1; }
    .custom-value input, .custom-value button { box-sizing: border-box; padding: 5px 7px; color: var(--vscode-input-foreground); background: var(--vscode-input-background); border: 1px solid var(--vscode-input-border, var(--vscode-panel-border)); }
    .custom-value button { cursor: pointer; }
    .diagram-shell { border: 1px solid var(--vscode-panel-border); border-radius: 6px; overflow: auto; min-height: 260px; }
    .diagram { display: block; }
    .edge { fill: none; stroke: var(--vscode-editorWidget-border, #888); stroke-width: 1.6; }
    .edge.active { stroke: var(--vscode-testing-iconPassed, #2e8b57); stroke-width: 3; }
    .edge-label { fill: var(--vscode-descriptionForeground); font-size: 12px; text-anchor: middle; }
    .node rect { fill: var(--vscode-editorWidget-background, var(--vscode-editor-background)); stroke: var(--vscode-panel-border); stroke-width: 1.5; }
    .node text { fill: var(--vscode-foreground); font-size: 12px; }
    .node.decision rect, .node.decision.selected rect { stroke: var(--vscode-editorWarning-foreground, #d7ba7d); }
    .node.selected:not(.decision) rect { stroke: var(--vscode-testing-iconPassed, #2e8b57); stroke-width: 2.5; }
    .node.user-selected rect.selection-frame { fill: none; stroke: var(--vscode-focusBorder); stroke-width: 3; pointer-events: none; }
    .node.unresolved rect { stroke: var(--vscode-editorWarning-foreground, #d7ba7d); stroke-dasharray: 5 3; }
    .node.start rect, .node.finish rect { fill: var(--vscode-editor-selectionBackground, #264f78); }
    .node.clickable { cursor: pointer; }
    .node.clickable:hover rect, .node.clickable:focus rect { stroke: var(--vscode-focusBorder); stroke-width: 3; }
    .source-link { cursor: pointer; }
    .source-link rect { fill: var(--vscode-editorWidget-background, var(--vscode-editor-background)); stroke: var(--vscode-focusBorder); stroke-width: 1; }
    .source-link path { fill: none; stroke: var(--vscode-foreground); stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round; }
    .source-link:hover rect, .source-link:focus rect { fill: var(--vscode-toolbar-hoverBackground); stroke-width: 2; }
    .legend { display: flex; flex-wrap: wrap; gap: 8px 18px; list-style: none; margin: 14px 0; padding: 0; color: var(--vscode-descriptionForeground); }
    .legend li { display: flex; align-items: center; gap: 7px; }
    .legend-swatch { display: inline-block; width: 22px; height: 13px; border: 2px solid var(--vscode-panel-border); border-radius: 4px; }
    .legend-swatch.start { background: var(--vscode-editor-selectionBackground, #264f78); }
    .legend-swatch.decision { border-color: var(--vscode-editorWarning-foreground, #d7ba7d); }
    .legend-swatch.unresolved { border-style: dashed; border-color: var(--vscode-editorWarning-foreground, #d7ba7d); }
    .legend-line { display: inline-block; width: 23px; border-top: 3px solid var(--vscode-testing-iconPassed, #2e8b57); }
    .status { padding: 10px 12px; margin: 14px 0; background: var(--vscode-textBlockQuote-background, transparent); }
    .status-message { padding: 5px 0; }
    .status-message.error { color: var(--vscode-errorForeground, #f14c4c); border-left: 3px solid var(--vscode-errorForeground, #f14c4c); padding-left: 9px; }
    .status-message.warning { border-left: 3px solid var(--vscode-editorWarning-foreground, #d7ba7d); padding-left: 9px; }
    .status[hidden] { display: none; }
    .status ul { margin: 6px 0 0; padding-left: 20px; }
    .status code { font-family: var(--vscode-editor-font-family, monospace); }
  </style>
</head>
<body>
  <h1>Interactive decision path</h1>
  <div class="intro">Choose parameter alternatives to show covered routes. Click a block to find values that activate it; hold Ctrl to select several blocks. Use the arrow in a block to open its original YAML.</div>
  <ul class="legend" aria-label="Diagram legend">
    <li><span class="legend-swatch start"></span>Start / completion</li>
    <li><span class="legend-swatch"></span>Stage, job, step, or sequential step group</li>
    <li><span class="legend-swatch decision"></span>Condition / if expression</li>
    <li><span class="legend-line"></span>Route covered by selected alternatives</li>
    <li><span class="legend-swatch unresolved"></span>Unresolved condition; both branches shown</li>
    <li>↗ Open source code</li>
  </ul>
  <section id="controls" class="controls" aria-label="Scenario inputs"></section>
  <div id="status" class="status" role="status" hidden></div>
  <div class="diagram-shell"><svg id="diagram" class="diagram" role="img" aria-label="Pipeline decision diagram"></svg></div>
  <p class="note">Runtime state and service-dependent expressions cannot be predicted locally; unresolved conditions show both branches.</p>
  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    const inputs = ${serializedInputs};
    const initialPanelState = ${serializedState};
    const restoredState = vscode.getState() || {};
    const hasRestoredPanelState = Array.isArray(restoredState.selectedNodeIds) &&
      restoredState.variants && typeof restoredState.variants === 'object' &&
      !Array.isArray(restoredState.variants);
    let panelState = {
      ...initialPanelState,
      variants: hasRestoredPanelState ? restoredState.variants : initialPanelState.variants,
      selectedNodeIds: hasRestoredPanelState
        ? restoredState.selectedNodeIds
        : initialPanelState.selectedNodeIds,
    };
    let variants = panelState.variants;
    let selectedNodeIds = panelState.selectedNodeIds;
    const controls = document.getElementById('controls');
    const status = document.getElementById('status');
    const diagramShell = document.querySelector('.diagram-shell');
    const svg = document.getElementById('diagram');
    const svgNamespace = 'http://www.w3.org/2000/svg';
    const controlStates = new Map();
    let savedView = {
      diagramScrollTop: 0,
      diagramScrollLeft: 0,
      pageScrollTop: 0,
      pageScrollLeft: 0,
      ...restoredState,
    };

    function savePanelState() {
      savedView = { ...savedView, variants, selectedNodeIds };
      vscode.setState(savedView);
    }

    function sameValue(left, right) {
      if (Object.is(left, right)) return true;
      if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false;
      return JSON.stringify(left) === JSON.stringify(right);
    }

    function readView() {
      return {
        diagramScrollTop: diagramShell.scrollTop,
        diagramScrollLeft: diagramShell.scrollLeft,
        pageScrollTop: window.scrollY,
        pageScrollLeft: window.scrollX,
      };
    }

    function saveView() {
      savedView = { ...savedView, ...readView() };
      savePanelState();
    }

    function restoreView(view = savedView) {
      requestAnimationFrame(() => {
        diagramShell.scrollTop = view.diagramScrollTop;
        diagramShell.scrollLeft = view.diagramScrollLeft;
        window.scrollTo(view.pageScrollLeft, view.pageScrollTop);
      });
    }

    diagramShell.addEventListener('scroll', saveView, { passive: true });
    window.addEventListener('scroll', saveView, { passive: true });
    window.addEventListener('focus', () => restoreView(savedView));

    function formatValue(value) {
      if (typeof value === 'string') return value;
      const formatted = JSON.stringify(value);
      return formatted === undefined ? String(value) : formatted;
    }

    function readVariants() {
      const current = {};
      controlStates.forEach((control, key) => {
        current[key] = control.choices
          .filter(choice => choice.checkbox.checked)
          .map(choice => choice.value);
      });
      return current;
    }

    function sendVariants() {
      variants = readVariants();
      saveView();
      vscode.postMessage({ type: 'update', variants, selectedNodeIds });
    }

    function addVariantChoice(control, value, checked) {
      const existing = control.choices.find(choice => sameValue(choice.value, value));
      if (existing) {
        if (checked) existing.checkbox.checked = true;
        return;
      }
      const label = document.createElement('label');
      label.className = 'variant-option';
      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.checked = checked;
      const text = document.createElement('span');
      text.textContent = formatValue(value);
      label.append(checkbox, text);
      control.options.append(label);
      control.choices.push({ value, checkbox });
      checkbox.addEventListener('change', sendVariants);
    }

    function createInputControl(input) {
      const card = document.createElement('div');
      card.className = 'input-card';
      const label = document.createElement('label');
      label.append(document.createTextNode(input.name + ' '));
      const kind = document.createElement('span');
      kind.textContent = '(' + input.kind + '; select alternatives) ';
      label.append(kind);
      const options = document.createElement('div');
      options.className = 'variant-options';
      const control = { options, choices: [] };
      controlStates.set(input.key, control);
      const selected = variants[input.key] || [];
      input.candidates.forEach(value =>
        addVariantChoice(control, value, selected.some(item => sameValue(item, value)))
      );
      selected.forEach(value => addVariantChoice(control, value, true));

      const customValue = document.createElement('input');
      customValue.type = 'text';
      customValue.placeholder = 'Add custom value (JSON accepted)';
      customValue.setAttribute('aria-label', 'Custom alternative for ' + input.name);
      const addCustom = document.createElement('button');
      addCustom.type = 'button';
      addCustom.textContent = 'Add';
      const addCustomValue = () => {
        const entered = customValue.value.trim();
        if (!entered) return;
        let value;
        try { value = JSON.parse(entered); }
        catch { value = entered; }
        addVariantChoice(control, value, true);
        customValue.value = '';
        sendVariants();
      };
      addCustom.addEventListener('click', addCustomValue);
      customValue.addEventListener('keydown', event => {
        if (event.key === 'Enter') {
          event.preventDefault();
          addCustomValue();
        }
      });
      const customRow = document.createElement('div');
      customRow.className = 'custom-value';
      customRow.append(customValue, addCustom);
      card.append(label, options, customRow);
      return card;
    }

    function syncVariants(nextVariants) {
      variants = nextVariants;
      controlStates.forEach((control, key) => {
        const selected = variants[key] || [];
        selected.forEach(value => addVariantChoice(control, value, true));
        control.choices.forEach(choice => {
          choice.checkbox.checked = selected.some(value => sameValue(value, choice.value));
        });
      });
    }

    function selectNode(nodeId, event) {
      const withControl = event.ctrlKey || event.metaKey;
      const next = withControl ? [...selectedNodeIds] : [];
      if (withControl && next.includes(nodeId)) {
        next.splice(next.indexOf(nodeId), 1);
      } else {
        next.push(nodeId);
      }
      variants = readVariants();
      selectedNodeIds = next;
      saveView();
      vscode.postMessage({
        type: 'selectNodes',
        variants,
        selectedNodeIds: next,
      });
    }

    function navigateToSource(node) {
      const locations = node.navigationRange ? [{
        label: 'Sequential steps',
        range: node.navigationRange,
      }] : node.sourceLocations ?? [{
        label: node.label,
        range: node.sourceRange,
      }];
      saveView();
      vscode.postMessage({ type: 'navigate', locations });
    }

    function svgElement(name, attributes) {
      const element = document.createElementNS(svgNamespace, name);
      Object.entries(attributes).forEach(([key, value]) => element.setAttribute(key, String(value)));
      return element;
    }

    function wrapLabel(label, maxLength) {
      const lines = [];
      for (const sourceLine of label.split('\\n')) {
        let line = '';
        for (const word of sourceLine.split(/\\s+/)) {
          if (line && (line + ' ' + word).length > maxLength) {
            lines.push(line);
            line = word;
          } else {
            line = line ? line + ' ' + word : word;
          }
        }
        if (line) lines.push(line);
      }
      return lines;
    }

    function render(nextState) {
      const view = readView();
      panelState = nextState;
      selectedNodeIds = nextState.selectedNodeIds;
      syncVariants(nextState.variants);
      savePanelState();
      const result = nextState.result;
      const graph = result.graph;
      const ranks = new Map(graph.nodes.map(node => [node.id, 0]));
      for (let pass = 0; pass < graph.nodes.length; pass++) {
        let changed = false;
        graph.edges.forEach(edge => {
          const rank = ranks.get(edge.from);
          if (rank !== undefined && rank + 1 > ranks.get(edge.to)) {
            ranks.set(edge.to, rank + 1);
            changed = true;
          }
        });
        if (!changed) break;
      }
      const nodeWidth = 220;
      const minimumNodeHeight = 28.7;
      const nodeHeights = new Map(graph.nodes.map(node => [
        node.id,
        Math.max(
          minimumNodeHeight,
          14 + wrapLabel(node.label, node.sourceRange ? 24 : 31).length * 15
        ),
      ]));
      const gapX = 92;
      const gapY = 48;
      const nodesById = new Map(graph.nodes.map(node => [node.id, node]));
      const lanes = new Map([[graph.nodes[0].id, 0]]);
      const incomingEdges = new Map();
      graph.edges.forEach(edge => {
        if (!incomingEdges.has(edge.to)) incomingEdges.set(edge.to, []);
        incomingEdges.get(edge.to).push(edge);
      });
      [...graph.nodes]
        .sort((left, right) => (ranks.get(left.id) || 0) - (ranks.get(right.id) || 0))
        .forEach(node => {
          if (node.id === graph.nodes[0].id) return;
          const candidates = (incomingEdges.get(node.id) || []).flatMap(edge => {
            const sourceLane = lanes.get(edge.from);
            if (sourceLane === undefined) return [];
            const source = nodesById.get(edge.from);
            let branchOffset = 0;
            if (source?.shape === 'decision') {
              if (edge.label === 'true') branchOffset = -0.5;
              if (edge.label === 'false') branchOffset = 0.5;
            }

            return [sourceLane + branchOffset];
          });
          lanes.set(
            node.id,
            candidates.length
              ? candidates.reduce((sum, lane) => sum + lane, 0) / candidates.length
              : 0
          );
        });

      const rankLayers = new Map();
      graph.nodes.forEach(node => {
        const rank = ranks.get(node.id) || 0;
        if (!rankLayers.has(rank)) rankLayers.set(rank, []);
        rankLayers.get(rank).push(node);
      });
      const orderedRanks = Array.from(rankLayers.keys()).sort((left, right) => left - right);
      const positions = new Map();
      const minimumLane = Math.min(0, ...lanes.values());
      const laneSpacing = nodeWidth + gapX;
      let nextY = 28;
      let diagramWidth = 56;
      orderedRanks.forEach(rank => {
        const nodes = rankLayers.get(rank).sort((left, right) =>
          (lanes.get(left.id) || 0) - (lanes.get(right.id) || 0) ||
          graph.nodes.indexOf(left) - graph.nodes.indexOf(right)
        );
        const rowHeight = Math.max(...nodes.map(node => nodeHeights.get(node.id)));
        let nextX = 28;
        nodes.forEach(node => {
          const isStart = node.id === graph.nodes[0].id;
          const desiredX = 28 + ((lanes.get(node.id) || 0) - minimumLane) * laneSpacing;
          const x = isStart ? 4 : Math.max(desiredX, nextX);
          const y = isStart ? 4 : nextY;
          positions.set(node.id, { x, y });
          nextX = x + laneSpacing;
          diagramWidth = Math.max(diagramWidth, x + nodeWidth + 28);
        });
        nextY += rowHeight + gapY;
      });
      const width = diagramWidth;
      const height = nextY - gapY + 28;
      svg.replaceChildren();
      svg.setAttribute('viewBox', '0 0 ' + width + ' ' + height);
      svg.setAttribute('width', String(width));
      svg.setAttribute('height', String(height));
      const defs = svgElement('defs', {});
      const marker = svgElement('marker', { id: 'arrow', viewBox: '0 0 10 10', refX: 9, refY: 5, markerWidth: 7, markerHeight: 7, orient: 'auto-start-reverse' });
      marker.append(svgElement('path', { d: 'M 0 0 L 10 5 L 0 10 z', fill: 'var(--vscode-editorWidget-border, #888)' }));
      const activeMarker = svgElement('marker', { id: 'arrow-active', viewBox: '0 0 10 10', refX: 9, refY: 5, markerWidth: 7, markerHeight: 7, orient: 'auto-start-reverse' });
      activeMarker.append(svgElement('path', { d: 'M 0 0 L 10 5 L 0 10 z', fill: 'var(--vscode-testing-iconPassed, #2e8b57)' }));
      defs.append(marker, activeMarker);
      svg.append(defs);
      graph.edges.forEach(edge => {
        const from = positions.get(edge.from);
        const to = positions.get(edge.to);
        if (!from || !to) return;
        const startX = from.x + nodeWidth / 2;
        const startY = from.y + nodeHeights.get(edge.from);
        const endX = to.x + nodeWidth / 2;
        const endY = to.y;
        const bend = Math.max(28, (endY - startY) / 2);
        const path = svgElement('path', {
          d: 'M ' + startX + ' ' + startY + ' C ' + startX + ' ' + (startY + bend) + ', ' + endX + ' ' + (endY - bend) + ', ' + endX + ' ' + endY,
          class: edge.highlighted ? 'edge active' : 'edge',
          'marker-end': edge.highlighted ? 'url(#arrow-active)' : 'url(#arrow)',
        });
        svg.append(path);
        if (edge.label) {
          const text = svgElement('text', { x: (startX + endX) / 2 + 8, y: (startY + endY) / 2, class: 'edge-label' });
          text.textContent = edge.label;
          svg.append(text);
        }
      });
      graph.nodes.forEach(node => {
        const position = positions.get(node.id);
        const outgoing = graph.edges.filter(edge => edge.from === node.id);
        const selected = outgoing.some(edge => edge.highlighted);
        const userSelected = selectedNodeIds.includes(node.id);
        const canSelect = node.shape === 'action' || node.shape === 'decision';
        const nodeHeight = nodeHeights.get(node.id);
        const group = svgElement('g', {
          class: 'node ' + node.shape + (selected ? ' selected' : '') +
            (node.shape === 'decision' && !selected ? ' unresolved' : '') +
            (userSelected ? ' user-selected' : '') +
            (canSelect ? ' clickable' : ''),
          transform: 'translate(' + position.x + ' ' + position.y + ')',
        });
        if (canSelect) {
          group.setAttribute('tabindex', '0');
          group.setAttribute('role', 'button');
          group.addEventListener('click', event => {
            if (event.target instanceof Element && event.target.closest('.source-link')) return;
            selectNode(node.id, event);
          });
          group.addEventListener('keydown', event => {
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault();
              selectNode(node.id, event);
            }
          });
        }
        group.append(svgElement('rect', { x: 0, y: 0, width: nodeWidth, height: nodeHeight, rx: 7 }));
        if (userSelected) {
          group.append(svgElement('rect', {
            x: -4,
            y: -4,
            width: nodeWidth + 8,
            height: nodeHeight + 8,
            rx: 10,
            class: 'selection-frame',
          }));
        }
        const text = svgElement('text', { x: 12, y: 17 });
        wrapLabel(node.label, node.sourceRange ? 24 : 31).forEach((line, index) => {
          const span = svgElement('tspan', { x: 12, dy: index === 0 ? 0 : 15 });
          span.textContent = line;
          text.append(span);
        });
        group.append(text);
        if (node.sourceRange) {
          const sourceLink = svgElement('g', {
            class: 'source-link',
            tabindex: 0,
            role: 'button',
            'aria-label': 'Open source code',
            transform: 'translate(' + (nodeWidth - 27) + ' 5)',
          });
          sourceLink.append(svgElement('rect', { x: 0, y: 0, width: 21, height: 21, rx: 3 }));
          sourceLink.append(svgElement('path', {
            d: 'M 5 16 L 16 5 M 9 5 H 16 V 12',
          }));
          sourceLink.addEventListener('click', event => {
            event.preventDefault();
            event.stopPropagation();
            event.stopImmediatePropagation();
            navigateToSource(node);
          });
          sourceLink.addEventListener('keydown', event => {
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault();
              event.stopPropagation();
              event.stopImmediatePropagation();
              navigateToSource(node);
            }
          });
          group.append(sourceLink);
        }
        const title = svgElement('title', {});
        title.textContent = node.members ? node.members.join('\\n') : node.label;
        group.append(title);
        svg.append(group);
      });
      renderStatus(nextState);
      restoreView(view);
    }

    function renderStatus(state) {
      status.replaceChildren();
      const messages = [];
      if (state.selectionIssue) {
        const issue = document.createElement('div');
        issue.className = 'status-message ' + state.selectionIssue.severity;
        issue.textContent = state.selectionIssue.message;
        messages.push(issue);
      }
      if (state.coverageWarning) {
        const warning = document.createElement('div');
        warning.className = 'status-message warning';
        warning.textContent = state.coverageWarning;
        messages.push(warning);
      }
      if (state.result.unresolvedConditions.length) {
        const section = document.createElement('div');
        section.className = 'status-message warning';
        const heading = document.createElement('strong');
        heading.textContent = 'Unresolved conditions';
        section.append(heading);
        const list = document.createElement('ul');
        state.result.unresolvedConditions.forEach(condition => {
          const item = document.createElement('li');
          const code = document.createElement('code');
          code.textContent = condition;
          item.append(code);
          list.append(item);
        });
        section.append(list);
        messages.push(section);
      }
      status.hidden = messages.length === 0;
      status.append(...messages);
    }

    inputs.forEach(input => controls.append(createInputControl(input)));
    window.addEventListener('message', event => {
      const message = event.data;
      if (message.type === 'state') render(message.state);
      if (message.type === 'error') {
        status.hidden = false;
        status.textContent = 'Could not update the decision path: ' + message.message;
      }
    });
    render(panelState);
    if (hasRestoredPanelState) {
      vscode.postMessage({ type: 'update', variants, selectedNodeIds });
    }
  </script>
</body>
</html>`;
}

function createNonce(): string {
  return randomBytes(16).toString('base64');
}
