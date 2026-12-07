// A minimal self-contained ESLint plugin, mounted via the config's
// `plugins`. Kept dependency-free so the fixture needs no node_modules:
//   - no-null            reports every `null` literal (suggestion only)
//   - prefer-array-some  reports `.filter` member access, with an auto fix
//                        (filter -> some) so it participates in source.fixAll
//   - no-secret-token    type-aware rule querying Go's TypeChecker via
//                        `parserServices.program.getTypeChecker()`
export default {
  meta: { name: 'local-plugin', version: '1.0.0' },
  rules: {
    'no-null': {
      meta: {
        type: 'suggestion',
        hasSuggestions: true,
        schema: [],
        messages: {
          error: 'Do not use `null`; prefer `undefined`.',
          replaceWithUndefined: 'Replace `null` with `undefined`.',
        },
      },
      create(context) {
        return {
          Literal(node) {
            if (node.raw !== 'null') return;
            context.report({
              node,
              messageId: 'error',
              suggest: [
                {
                  messageId: 'replaceWithUndefined',
                  fix: (fixer) => fixer.replaceText(node, 'undefined'),
                },
              ],
            });
          },
        };
      },
    },
    'prefer-array-some': {
      meta: {
        type: 'suggestion',
        fixable: 'code',
        schema: [],
        messages: { preferSome: 'Prefer `.some(…)` over `.filter(…)`.' },
      },
      create(context) {
        return {
          MemberExpression(node) {
            if (
              node.property &&
              node.property.type === 'Identifier' &&
              node.property.name === 'filter'
            ) {
              context.report({
                node: node.property,
                messageId: 'preferSome',
                fix: (fixer) => fixer.replaceText(node.property, 'some'),
              });
            }
          },
        };
      },
    },
    'no-secret-token': {
      meta: {
        type: 'problem',
        schema: [],
        messages: {
          disallowed: 'Disallowed SecretToken value (inferred type: {{type}}).',
        },
      },
      create(context) {
        return {
          VariableDeclarator(node) {
            const services = context.sourceCode.parserServices;
            if (!services?.program || !services.esTreeNodeToTSNodeMap) return;
            const checker = services.program.getTypeChecker();
            const tsNode = services.esTreeNodeToTSNodeMap.get(node.id);
            if (!tsNode) return;
            const typeName = checker.typeToString(
              checker.getTypeAtLocation(tsNode),
            );
            if (typeName === 'SecretToken') {
              context.report({
                node: node.id,
                messageId: 'disallowed',
                data: { type: typeName },
              });
            }
          },
        };
      },
    },
  },
};
