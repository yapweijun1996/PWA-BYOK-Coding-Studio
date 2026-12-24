import highlighter from 'highlight.js/lib/core';
import bash from 'highlight.js/lib/languages/bash';
import css from 'highlight.js/lib/languages/css';
import javascript from 'highlight.js/lib/languages/javascript';
import json from 'highlight.js/lib/languages/json';
import markdown from 'highlight.js/lib/languages/markdown';
import python from 'highlight.js/lib/languages/python';
import sql from 'highlight.js/lib/languages/sql';
import typescript from 'highlight.js/lib/languages/typescript';
import xml from 'highlight.js/lib/languages/xml';
import yaml from 'highlight.js/lib/languages/yaml';

for (const [name, grammar] of Object.entries({ bash, css, javascript, json, markdown, python, sql, typescript, xml, yaml })) {
  highlighter.registerLanguage(name, grammar);
}

export function highlight(code: HTMLElement, source: string, language: string): void {
  code.className = `language-${language}`;
  code.textContent = source;
  delete code.dataset.highlighted;
  highlighter.highlightElement(code);
}
