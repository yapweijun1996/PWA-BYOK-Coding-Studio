import { t } from '../i18n';
import { generate, ident, parse, walk, type Url } from 'css-tree';
import type { PreviewDiagnostic } from './preview-assets';

const groups = new Set(['media', 'supports', 'layer', 'container']);
const functions = new Set([
  'var', 'env', 'calc', 'min', 'max', 'clamp', 'repeat', 'minmax', 'fit-content',
  'rgb', 'rgba', 'hsl', 'hsla', 'hwb', 'oklch', 'oklab', 'lab', 'lch', 'color', 'color-mix', 'light-dark',
  'linear-gradient', 'radial-gradient', 'conic-gradient', 'repeating-linear-gradient',
  'repeating-radial-gradient', 'repeating-conic-gradient', 'cubic-bezier', 'steps',
  'translate', 'translatex', 'translatey', 'translatez', 'translate3d', 'scale', 'scalex',
  'scaley', 'scalez', 'scale3d', 'rotate', 'rotatex', 'rotatey', 'rotatez', 'rotate3d',
  'matrix', 'matrix3d', 'skew', 'skewx', 'skewy', 'perspective', 'drop-shadow',
  'blur', 'brightness', 'contrast', 'grayscale', 'hue-rotate', 'invert', 'opacity', 'saturate', 'sepia',
  'counter', 'counters', 'inset', 'circle', 'ellipse', 'polygon', 'path',
]);

export async function previewCss(
  text: string,
  context: 'stylesheet' | 'declarationList' | 'mediaQueryList',
  source: string,
  image: (url: string, where: string) => Promise<string | undefined>,
  report: PreviewDiagnostic,
): Promise<string> {
  const images: { node: Url; where: string }[] = [];
  try {
    const ast = parse(text, {
      context,
      positions: true,
      parseCustomProperty: true,
      onParseError: () => report(t('issues.badCss', { where: source })),
    });
    walk(ast, (node, item, list) => {
      const where = `${source}:${node.loc?.start.line ?? 1}`;
      if ((node.type === 'Atrule' && (!groups.has(ident.decode(node.name).toLowerCase()) || node.prelude?.type === 'Raw'))
        || (node.type === 'Rule' && node.prelude.type === 'Raw') || node.type === 'Raw') {
        if (item && list) list.remove(item);
        report(node.type === 'Atrule' ? t('issues.omittedAtRule', { where, name: node.name }) : t('issues.omittedRule', { where }));
        return walk.skip;
      }
      if (node.type !== 'Declaration') return;
      const urls: Url[] = [];
      let unsupported = false;
      walk(node.value, (value) => {
        if (value.type === 'Url') urls.push(value);
        if (value.type === 'Raw' || (value.type === 'Function' && !functions.has(ident.decode(value.name).toLowerCase()))) {
          unsupported = true;
        }
      });
      if (unsupported) {
        if (item && list) list.remove(item);
        report(t('issues.omittedValue', { where, property: node.property }));
      } else {
        for (const url of urls) images.push({ node: url, where });
      }
      return walk.skip;
    });
    for (const { node, where } of images) node.value = (await image(node.value, where)) ?? 'data:,';
    return generate(ast);
  } catch {
    report(t('issues.cssFailed', { where: source }));
    return '';
  }
}
