// Framework runtimes for the sandbox. They ship in the app bundle, never from a network, and load only when a project needs them.
export type Runtime = 'react' | 'vue';

export async function runtimeSources(runtime: Runtime): Promise<string[]> {
  if (runtime === 'react') {
    const [react, dom] = await Promise.all([
      import('../../node_modules/react/umd/react.production.min.js?raw'),
      import('../../node_modules/react-dom/umd/react-dom.production.min.js?raw'),
    ]);
    return [react.default, dom.default];
  }
  return [(await import('../../node_modules/vue/dist/vue.global.prod.js?raw')).default];
}
