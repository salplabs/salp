export interface Expression {
  walk(visit: (expression: Expression) => Expression | undefined): Expression
  toString(): string
}

export class CustomMolang {
  constructor(environment: Record<string, unknown>)
  parse(source: string): Expression
  transform(source: string): string
}

export class Molang {
  constructor(environment?: Record<string, unknown>, config?: Record<string, unknown>)
}

export const expressions: Record<string, unknown>
