import highlighter from 'highlight.js/lib/core';
import css from 'highlight.js/lib/languages/css';
import javascript from 'highlight.js/lib/languages/javascript';
import json from 'highlight.js/lib/languages/json';
import markdown from 'highlight.js/lib/languages/markdown';
import typescript from 'highlight.js/lib/languages/typescript';
import xml from 'highlight.js/lib/languages/xml';
import yaml from 'highlight.js/lib/languages/yaml';

for (const [name, grammar] of Object.entries({ css, javascript, json, markdown, typescript, xml, yaml })) {
  highlighter.registerLanguage(name, grammar);
}

export function highlight(code: HTMLElement, source: string, language: string): void {
  code.className = `language-${language}`;
  code.textContent = source;
  delete code.dataset.highlighted;
  highlighter.highlightElement(code);
}
