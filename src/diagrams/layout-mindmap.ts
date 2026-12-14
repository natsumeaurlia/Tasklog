import type { LayoutPlan } from './editor-commands.ts';
import { orderedGraph, type Vertex } from './layout.ts';

const siblingGap = 32;
const levelGap = 80;

type Branch = {
  node: Vertex;
  children: Branch[];
  span: number;
  centerY: number;
  side: number;
};

function height(branches: Branch[]) {
  return branches.reduce((sum, branch) => sum + branch.span + siblingGap, -siblingGap);
}

function stack(branches: Branch[], center: number, side: number) {
  let y = center - height(branches) / 2;
  for (const branch of branches) {
    branch.centerY = y + branch.span / 2;
    branch.side = side;
    y += branch.span + siblingGap;
  }
}

// Each branch reserves the full height of its descendants. Only the direct
// children of a root switch sides; deeper descendants stay on that side.
export const mindMap: LayoutPlan = (...args) => {
  const nodes = orderedGraph(...args);
  if (!nodes.some((node) => node.parent)) throw new Error('コネクタでつないだ図形を選んでください。');
  const branches = new Map<Vertex, Branch>();
  const widths: number[] = [];
  for (const node of nodes) {
    const { box } = node.item;
    const branch: Branch = { node, children: [], span: box[3], centerY: 0, side: 0 };
    branches.set(node, branch);
    widths[node.depth] = Math.max(widths[node.depth] ?? 0, box[2]);
    if (node.parent) branches.get(node.parent)!.children.push(branch);
  }
  const offsets = [0];
  for (let i = 1; i < widths.length; i++) offsets.push(offsets[i - 1] + (widths[i - 1] + widths[i]) / 2 + levelGap);
  for (let i = nodes.length - 1; i >= 0; i--) {
    const branch = branches.get(nodes[i])!;
    if (branch.node.parent) branch.span = Math.max(branch.span, height(branch.children));
  }

  // Keep the first root fixed. Position any disconnected trees below it.
  const [x, y, width, h] = nodes[0].item.box;
  const centerX = x + width / 2;
  let bottom = y;
  for (const branch of branches.values()) {
    const { node, children } = branch;
    if (node.parent) stack(children, branch.centerY, branch.side);
    else {
      const left: Branch[] = [],
        right: Branch[] = [];
      let l = 0,
        r = 0;
      for (const child of children) {
        if (r <= l) {
          right.push(child);
          r += child.span + siblingGap;
        } else {
          left.push(child);
          l += child.span + siblingGap;
        }
      }
      branch.span = Math.max(branch.span, height(left), height(right));
      branch.centerY = node === nodes[0] ? y + h / 2 : bottom + levelGap + branch.span / 2;
      bottom = branch.centerY + branch.span / 2;
      stack(left, branch.centerY, -1);
      stack(right, branch.centerY, 1);
    }
    const { box, delta } = node.item;
    delta[0] = centerX + branch.side * offsets[node.depth] - box[0] - box[2] / 2;
    delta[1] = branch.centerY - box[1] - box[3] / 2;
  }
};
