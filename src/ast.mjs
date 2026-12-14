import { relative, sep } from 'node:path';

export function sourcePath(context) {
  return relative(context.cwd, context.physicalFilename).split(sep).join('/');
}

export function propertyName(node) {
  const key = node.property ?? node.key;
  if (key?.type === 'Identifier' && !node.computed) {
    return key.name;
  }
  return key?.type === 'Literal' ? key.value : undefined;
}

export function stringValue(node) {
  if (node?.type === 'BinaryExpression' && node.operator === '+') {
    const left = stringValue(node.left);
    const right = stringValue(node.right);
    return left !== undefined && right !== undefined ? left + right : undefined;
  }
  if (node?.type === 'Literal' && typeof node.value === 'string') {
    return node.value;
  }
  if (node?.type === 'TemplateLiteral' && !node.expressions.length) {
    return node.quasis[0].value.cooked;
  }
  return undefined;
}
