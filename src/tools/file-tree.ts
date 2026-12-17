interface Folder {
  folders: Map<string, Folder>;
  files: { name: string; path: string }[];
}

const compareNames = new Intl.Collator('en-US', { numeric: true }).compare;
const newFolder = (): Folder => ({ folders: new Map(), files: [] });

function buildTree(paths: readonly string[]): Folder {
  const root = newFolder();
  for (const path of paths) {
    const parts = path.split('/');
    const name = parts.pop()!;
    let folder = root;
    for (const part of parts) {
      let child = folder.folders.get(part);
      if (!child) {
        child = newFolder();
        folder.folders.set(part, child);
      }
      folder = child;
    }
    folder.files.push({ name, path });
  }
  return root;
}

export function renderFileTree(
  list: HTMLUListElement, paths: readonly string[], selected: string, expanded: Set<string>, filtering: boolean,
) {
  function renderFolder(folder: Folder, parent: string): DocumentFragment {
    const entries = document.createDocumentFragment();
    for (const [name, child] of [...folder.folders].sort(([a], [b]) => compareNames(a, b))) {
      const path = parent ? `${parent}/${name}` : name;
      const entry = document.createElement('li');
      const details = document.createElement('details');
      const summary = document.createElement('summary');
      const icon = document.createElement('span');
      const label = document.createElement('span');
      const children = document.createElement('ul');
      details.className = 'file-folder';
      details.dataset.folder = path;
      details.open = filtering || expanded.has(path);
      details.ontoggle = () => {
        if (filtering || !details.isConnected) return;
        if (details.open) expanded.add(path);
        else expanded.delete(path);
      };
      summary.title = path;
      icon.className = 'folder-icon';
      icon.setAttribute('aria-hidden', 'true');
      label.className = 'file-tree-label';
      label.textContent = name;
      children.className = 'file-tree-children';
      children.append(renderFolder(child, path));
      summary.append(icon, label);
      details.append(summary, children);
      entry.append(details);
      entries.append(entry);
    }
    for (const file of folder.files.sort((a, b) => compareNames(a.name, b.name))) {
      const entry = document.createElement('li');
      const button = document.createElement('button');
      const icon = document.createElement('span');
      const label = document.createElement('span');
      button.type = 'button';
      button.className = 'file-entry';
      button.dataset.path = file.path;
      button.title = file.path;
      icon.className = 'document-icon';
      icon.setAttribute('aria-hidden', 'true');
      label.className = 'file-tree-label';
      label.textContent = file.name;
      if (file.path === selected) button.setAttribute('aria-current', 'true');
      button.append(icon, label);
      entry.append(button);
      entries.append(entry);
    }
    return entries;
  }

  list.replaceChildren(renderFolder(buildTree(paths), ''));
}
