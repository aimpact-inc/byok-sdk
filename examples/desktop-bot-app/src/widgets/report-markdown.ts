import type { ReportRecord } from '../host/store/types.ts';

const literal = (text: string) => text.replace(/[\r\n]+/g, ' ').replace(/[\\*`_~\[\]<>|]/g, '\\$&');

/**
 * A report as Markdown (Notion pages, 飞书 and 钉钉 documents): its stored layout spec. A data block draws a bound
 * finance snapshot, which has no Markdown form, so it is left out; the spec has no table element of its own.
 */
export function reportMarkdown(report: Pick<ReportRecord, 'spec'>): { title: string; markdown: string } {
  const { spec } = report;
  const elements = new Map(spec.elements.map(element => [element.id, element]));
  const sections: string[] = [];
  const walk = (id: string, level: number) => {
    const node = elements.get(id)!;
    const heading = '#'.repeat(Math.min(level, 4));
    switch (node.type) {
      case 'report_root':
        if (node.props.subtitle) sections.push(literal(node.props.subtitle));
        break;
      case 'section':
        sections.push(`${heading} ${literal(node.props.heading)}`);
        if (node.props.description) sections.push(literal(node.props.description));
        level++;
        break;
      case 'tab_panel':
        sections.push(`${heading} ${literal(node.props.label)}`);
        level++;
        break;
      case 'narrative':
        sections.push(node.props.markdown);
        break;
      case 'callout':
        if (node.props.title) sections.push(`${heading} ${literal(node.props.title)}`);
        sections.push(node.props.body);
        break;
    }
    if ('children' in node) for (const child of node.children) walk(child, level);
  };
  const root = elements.get(spec.root)!;
  if (root.type !== 'report_root') throw new Error('Report has no root');
  walk(root.id, 2);
  return { title: root.props.title, markdown: sections.join('\n\n') };
}
