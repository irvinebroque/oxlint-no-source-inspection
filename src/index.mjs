import { createHash } from 'node:crypto';
import { propertyName, sourcePath, stringValue } from './ast.mjs';

const sourceExtension = /\.(?:[cm]?[jt]sx?|astro|css|scss)(?:$|[?#])/iu;
const sourceDirectory = /(?:^|\/)src(?:\/|$)/u;
const dataExtension = /\.(?:json[cl]?|sql|ttf|woff2?|svg|png|jpe?g|md|txt|csv|bin)(?:$|[?#])/iu;
const fsRead = new Set(['readFile', 'readFileSync', 'createReadStream']);
const checks = new Set([
  'match',
  'matchAll',
  'doesNotMatch',
  'includes',
  'indexOf',
  'test',
  'toMatch',
  'toContain',
  'startsWith',
  'endsWith',
]);

function readsDataFile(source, path) {
  if (path?.type === 'Identifier') {
    for (let scope = source.getScope(path); scope; scope = scope.upper) {
      const binding = scope.set.get(path.name);
      if (!binding) {
        continue;
      }
      const declaration = binding.defs[0];
      if (
        binding.defs.length !== 1 ||
        declaration?.parent?.kind !== 'const' ||
        declaration.node.id?.type !== 'Identifier'
      ) {
        return false;
      }
      path = declaration.node.init;
      break;
    }
  }
  if (
    path?.type === 'CallExpression' &&
    ['join', 'resolve'].includes(path.callee.name ?? propertyName(path.callee))
  ) {
    path = path.arguments.at(-1);
  }
  return dataExtension.test(stringValue(path) ?? '');
}

function enclosingHelper(node) {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (parent.type === 'FunctionDeclaration') {
      return parent.id?.name;
    }
    if (parent.type === 'ArrowFunctionExpression' || parent.type === 'FunctionExpression') {
      return parent.parent.type === 'VariableDeclarator' ? parent.parent.id.name : undefined;
    }
  }
  return undefined;
}

// Keep permissions attached to concrete reads, helper calls and checks. Neither a
// second input nor a new assertion gets a free pass in an already reviewed file.
export const rule = {
  meta: {
    schema: [
      {
        type: 'object',
        properties: {
          exceptions: {
            type: 'object',
            additionalProperties: {
              type: 'object',
              properties: {
                signature: { type: 'string' },
                reason: { type: 'string' },
              },
              required: ['signature', 'reason'],
              additionalProperties: false,
            },
          },
        },
        additionalProperties: false,
      },
    ],
  },
  create(context) {
    const exceptions = context.options[0]?.exceptions ?? {};
    const file = sourcePath(context);
    const approval = Object.hasOwn(exceptions, file) ? exceptions[file] : undefined;
    const reads = new Set(fsRead);
    const helpers = new Set();
    const sources = new Map();
    const calls = [];
    const sites = new Set();

    function inspect(arg, declarations) {
      if (!arg) {
        return false;
      }
      const literal = stringValue(arg);
      if (literal !== undefined) {
        return (
          sourceExtension.test(literal) ||
          (sourceDirectory.test(literal) && !dataExtension.test(literal))
        );
      }
      const nested = (node) => inspect(node, declarations);
      switch (arg.type) {
        case 'Identifier': {
          const declaration = sources.get(arg.name);
          if (declaration) {
            declarations?.add(declaration);
          }
          return Boolean(declaration);
        }
        case 'AwaitExpression':
          return nested(arg.argument);
        case 'TemplateLiteral': {
          const path = arg.quasis.map((part) => part.value.raw).join('*');
          return (
            !dataExtension.test(path) &&
            (sourceExtension.test(path) ||
              sourceDirectory.test(path) ||
              arg.expressions.some(nested))
          );
        }
        case 'NewExpression':
        case 'CallExpression': {
          const name = arg.callee.name ?? propertyName(arg.callee);
          if (name === 'URL') {
            const path = arg.arguments[0];
            const suffix =
              path?.type === 'TemplateLiteral' ? path.quasis.at(-1).value.raw : stringValue(path);
            if (dataExtension.test(suffix ?? '')) {
              return false;
            }
          }
          if (
            ['join', 'resolve'].includes(name) &&
            dataExtension.test(stringValue(arg.arguments.at(-1)) ?? '')
          ) {
            return false;
          }
          return arg.arguments.some(nested);
        }
        case 'ArrayExpression':
          return arg.elements.some(nested);
        case 'BinaryExpression':
          return nested(arg.left) || nested(arg.right);
        case 'ConditionalExpression':
          return nested(arg.consequent) || nested(arg.alternate);
        default:
          return false;
      }
    }

    function rawImport(node) {
      const specifier = stringValue(node.source);
      if (specifier && inspect(node.source) && /[?&]raw(?:&|$)/u.test(specifier)) {
        sites.add(node);
      }
    }

    return {
      ImportDeclaration(node) {
        rawImport(node);
        for (const specifier of node.specifiers) {
          if (fsRead.has(specifier.imported?.name)) {
            reads.add(specifier.local.name);
          }
        }
      },
      ImportExpression: rawImport,
      VariableDeclarator(node) {
        if (node.id.type === 'Identifier') {
          if (inspect(node.init)) {
            sources.set(node.id.name, node);
          }
          if (reads.has(node.init?.name ?? (node.init && propertyName(node.init)))) {
            reads.add(node.id.name);
          }
        }
        if (node.id.type === 'ObjectPattern') {
          for (const binding of node.id.properties) {
            if (fsRead.has(propertyName(binding)) && binding.value?.type === 'Identifier') {
              reads.add(binding.value.name);
            }
          }
        }
      },
      ForOfStatement(node) {
        const binding = node.left.declarations?.[0]?.id;
        if (binding?.type === 'Identifier' && inspect(node.right)) {
          sources.set(binding.name, node.right);
        }
      },
      CallExpression(node) {
        const name = node.callee.name ?? propertyName(node.callee);
        if (name) {
          calls.push([node, name]);
        }
      },
      'Program:exit'(program) {
        const wrappers = new Set();
        for (const [node, name] of calls) {
          if (!reads.has(name)) {
            continue;
          }
          const helper = enclosingHelper(node);
          // A helper reading fixed data outputs need not read any of its source-file arguments.
          if (helper && !readsDataFile(context.sourceCode, node.arguments[0])) {
            wrappers.add(helper);
          }
          if (inspect(node.arguments[0], sites)) {
            sites.add(node);
            if (helper) {
              helpers.add(helper);
            }
          }
        }
        for (const [node, name] of calls) {
          if (
            helpers.has(name) ||
            (wrappers.has(name) && node.arguments.some((arg) => inspect(arg, sites)))
          ) {
            sites.add(node);
          }
        }

        if (sites.size === 0) {
          if (approval) {
            context.report({
              node: program,
              message: 'Remove the stale source inspection exception.',
            });
          }
          return;
        }
        for (const [node, name] of calls) {
          if (reads.has(name) || (checks.has(name) && node.callee.type === 'MemberExpression')) {
            sites.add(node);
          }
        }
        const expressions = Array.from(sites, (node) => context.sourceCode.getText(node));
        const signature = createHash('sha256').update(JSON.stringify(expressions)).digest('hex');
        if (approval?.signature === signature && approval.reason?.trim()) {
          return;
        }
        context.report({
          node: sites.values().next().value,
          message: `Test observable behavior or enforce syntax in Oxlint. For indispensable source inspection, configure a reviewed exception with signature ${signature}.`,
        });
      },
    };
  },
};

export default {
  meta: { name: 'oxlint-no-source-inspection' },
  rules: {
    'no-source-inspection': rule,
  },
};
