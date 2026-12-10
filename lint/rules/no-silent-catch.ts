import { contains, type Node, type Rule } from '../rule.ts';

// Calls that throw to say "this input is not valid". Catching one of them is how the input is tested.
const PARSER = /^(JSON\.parse|atob|decodeURIComponent|URL|MIMEType)$|\.json$/;

const rule: Rule = {
  meta: {
    type: 'problem',
    docs: { description: 'A catch uses the error or rethrows, unless the try only parses an input.' },
    messages: {
      silent:
        'This catch discards the error. Use it (log it, report it, convert it), rethrow it, or keep in the try only the call that parses the input.',
    },
  },
  create(context) {
    const { sourceCode } = context;
    const isParserCall = (node: Node) =>
      (node.type === 'CallExpression' || node.type === 'NewExpression') && PARSER.test(sourceCode.getText(node.callee));
    // Nothing but parsing can fail in such a block, so the catch knows what it caught without looking.
    const onlyParses = (block: Node) =>
      contains(block, isParserCall) && !contains(block, (node) => node.type === 'AwaitExpression' && !isParserCall(node.argument));

    return {
      CatchClause(node) {
        const usesError = sourceCode.getDeclaredVariables(node).some((variable) => variable.references.length > 0);
        if (usesError || contains(node.body, (inner) => inner.type === 'ThrowStatement')) return;
        const { block } = node.parent as Extract<Node, { type: 'TryStatement' }>;
        if (node.body.body.length > 0 && onlyParses(block)) return;
        context.report({ node, messageId: 'silent' });
      },
    };
  },
};

export default rule;
