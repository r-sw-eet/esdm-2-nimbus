import { FeelError, Token, tokenize } from './lexer.ts';

export type FeelNode =
    | { t: 'or'; l: FeelNode; r: FeelNode }
    | { t: 'and'; l: FeelNode; r: FeelNode }
    | { t: 'not'; e: FeelNode }
    // `time`, which the check sets: a side is a date or a date-time, so the two are compared as instants.
    | { t: 'bin'; op: string; l: FeelNode; r: FeelNode; time?: boolean }
    | { t: 'in'; e: FeelNode; list: FeelNode[]; time?: boolean }
    | { t: 'id'; name: string }
    | { t: 'str'; v: string }
    | { t: 'num'; v: number }
    | { t: 'bool'; v: boolean }
    // Without this, `null` lexes as a name and binds as an unknown field.
    | { t: 'null' }
    // Unary minus. A negative *literal* folds into a num node instead.
    | { t: 'neg'; e: FeelNode }
    // `if c then a else b`. Lowest precedence, so the branches are whole expressions.
    | { t: 'cond'; c: FeelNode; a: FeelNode; b: FeelNode }
    // `customer.name`: a property of an object-typed field.
    | { t: 'path'; target: FeelNode; property: string }
    // `every x in xs satisfies p` and its `some` twin.
    | { t: 'quant'; every: boolean; variable: string; collection: FeelNode; predicate: FeelNode }
    // Arguments are what make date, duration, `starts with` and contains expressible at all.
    | { t: 'call'; fn: string; args: FeelNode[]; time?: boolean }
    // `lines[qty > 1]`: the items of a list for which the condition holds. `names` are the properties of
    // the item, which the check sets from the schema.
    | { t: 'filter'; list: FeelNode; cond: FeelNode; names?: string[] };

// @v05only {
// const FUNCTIONS = ['date', 'duration', 'contains', 'count', 'sum'];
// @v05only }
const FUNCTIONS = ['date', 'duration', 'contains', 'count', 'sum', 'string', 'number']; // @v06

const COMPARISONS = ['=', '!=', '<', '<=', '>', '>='];

const range = (value: FeelNode, low: FeelNode, high: FeelNode): FeelNode => ({
    t: 'and',
    l: { t: 'bin', op: '>=', l: value, r: low },
    r: { t: 'bin', op: '<=', l: value, r: high },
});

/**
 * Recursive-descent parser for the FEEL subset (proposal 0002). Produces a
 * discriminated-union AST. Precedence: or < and < comparison < primary.
 *
 * Supported: comparisons (= != < <= > >=), and/or/not(...), membership
 * (x in [a, b], x in <list expression>), parentheses, string/number/boolean literals, identifiers
 * (field references) and the niladic functions today()/now().
 */
export const parseFeel = (source: string): FeelNode => {
    const parser = new Parser(tokenize(source));
    const ast = parser.parseOr();
    parser.expectType('eof');

    return ast;
};

class Parser {
    private i = 0;

    constructor(private readonly tokens: Token[]) {}

    private peek(): Token {
        return this.tokens[this.i];
    }

    private advance(): void {
        this.i++;
    }

    private at(value: string): boolean {
        return this.peek().value === value;
    }

    private isKeyword(keyword: string): boolean {
        const token = this.peek();

        return token.type === 'name' && token.value === keyword;
    }

    private eat(value: string): void {
        if (!this.at(value)) {
            throw new FeelError(`Expected "${value}", got "${this.peek().value}"`);
        }
        this.advance();
    }

    expectType(type: Token['type']): void {
        if (this.peek().type !== type) {
            throw new FeelError(`Expected ${type}, got "${this.peek().value}"`);
        }
    }

    parseOr(): FeelNode {
        // `every x in xs satisfies p` and its `some` twin bind the variable for the predicate only.
        if (this.isKeyword('every') || this.isKeyword('some')) {
            const every = this.isKeyword('every');
            this.advance();
            const variable = this.peek().value;
            this.expectType('name');
            this.advance();
            if (!this.isKeyword('in')) {
                throw new FeelError('Expected "in" in a quantified expression');
            }
            this.advance();
            const collection = this.parsePostfix();
            if (!this.isKeyword('satisfies')) {
                throw new FeelError('Expected "satisfies" in a quantified expression');
            }
            this.advance();

            return { t: 'quant', every, variable, collection, predicate: this.parseOr() };
        }

        // `if` sits at the lowest precedence, so its branches are whole expressions and it needs
        // no parentheses to hold them.
        if (this.isKeyword('if')) {
            this.advance();
            const c = this.parseOr();
            if (!this.isKeyword('then')) {
                throw new FeelError('Expected "then" in a conditional');
            }
            this.advance();
            const a = this.parseOr();
            if (!this.isKeyword('else')) {
                throw new FeelError('Expected "else" in a conditional');
            }
            this.advance();

            return { t: 'cond', c, a, b: this.parseOr() };
        }

        let left = this.parseAnd();
        while (this.isKeyword('or')) {
            this.advance();
            left = { t: 'or', l: left, r: this.parseAnd() };
        }

        return left;
    }

    private parseAnd(): FeelNode {
        let left = this.parseComparison();
        while (this.isKeyword('and')) {
            this.advance();
            left = { t: 'and', l: left, r: this.parseComparison() };
        }

        return left;
    }

    private parseComparison(): FeelNode {
        const left = this.parseAdditive();
        const token = this.peek();

        if (token.type === 'op' && COMPARISONS.includes(token.value)) {
            this.advance();

            return { t: 'bin', op: token.value, l: left, r: this.parseAdditive() };
        }

        if (this.isKeyword('in')) {
            this.advance();

            return this.parseMembership(left);
        }

        // `x between a and b` is sugar for two comparisons; desugaring here keeps every
        // compiler in the family unaware that it exists.
        if (this.isKeyword('between')) {
            this.advance();
            const low = this.parseAdditive();
            if (!this.isKeyword('and')) {
                throw new FeelError('Expected "and" in a between expression');
            }
            this.advance();

            return range(left, low, this.parseAdditive());
        }

        return left;
    }

    /** Left-associative, and binding tighter than any comparison. */
    private parseAdditive(): FeelNode {
        let left = this.parseMultiplicative();
        while (this.at('+') || this.at('-')) {
            const op = this.peek().value;
            this.advance();
            left = { t: 'bin', op, l: left, r: this.parseMultiplicative() };
        }

        return left;
    }

    /** Binds tighter than `+` and `-`. */
    private parseMultiplicative(): FeelNode {
        let left = this.parsePostfix();
        while (this.at('*') || this.at('/')) {
            const op = this.peek().value;
            this.advance();
            left = { t: 'bin', op, l: left, r: this.parsePostfix() };
        }

        return left;
    }

    /** `a.b` and `a[condition]` bind tighter than any operator. */
    private parsePostfix(): FeelNode {
        let node = this.parsePrimary();
        while (this.at('.') || this.at('[')) {
            if (this.at('[')) {
                this.advance();
                const cond = this.parseOr();
                this.eat(']');
                node = { t: 'filter', list: node, cond };
                continue;
            }
            this.advance();
            const property = this.peek().value;
            this.expectType('name');
            this.advance();
            node = { t: 'path', target: node, property };
        }

        return node;
    }

    /** Returns the function name if this token (plus maybe the next) starts a supported call. */
    private functionName(name: string): string | null {
        if (
            (name === 'starts' || name === 'ends') &&
            this.tokens[this.i + 1]?.value === 'with' &&
            this.tokens[this.i + 2]?.value === '('
        ) {
            return `${name} with`;
        }
        if (
            name === 'list' && this.tokens[this.i + 1]?.value === 'contains' &&
            this.tokens[this.i + 2]?.value === '('
        ) {
            return 'list contains';
        }
        if (FUNCTIONS.includes(name) && this.tokens[this.i + 1]?.value === '(') {
            return name;
        }

        return null;
    }

    private arguments(): FeelNode[] {
        this.eat('(');
        const args: FeelNode[] = [];
        if (!this.at(')')) {
            args.push(this.parseOr());
            while (this.at(',')) {
                this.advance();
                args.push(this.parseOr());
            }
        }
        this.eat(')');

        return args;
    }

    /**
     * `x in [a, b]` stays a membership test; `x in [1..10]` desugars to a range; `x in <list expression>` desugars
     * to `list contains(<list expression>, x)`, so no compiler needs to know it.
     */
    private parseMembership(left: FeelNode): FeelNode {
        if (!this.at('[')) {
            const list = this.parsePostfix();
            // A literal is never a list: `a in 1` stays the syntax error it was before.
            if (['num', 'str', 'bool', 'null', 'neg'].includes(list.t)) {
                throw new FeelError('Expected a list after "in", got a literal');
            }
            return { t: 'call', fn: 'list contains', args: [list, left] };
        }
        this.eat('[');
        if (this.at(']')) {
            this.eat(']');

            return { t: 'in', e: left, list: [] };
        }

        const first = this.parsePrimary();
        if (this.at('..')) {
            this.advance();
            const high = this.parsePrimary();
            this.eat(']');

            return range(left, first, high);
        }

        const items: FeelNode[] = [first];
        while (this.at(',')) {
            this.advance();
            items.push(this.parsePrimary());
        }
        this.eat(']');

        return { t: 'in', e: left, list: items };
    }

    private parsePrimary(): FeelNode {
        const token = this.peek();

        if (this.at('-')) {
            this.advance();
            if (this.peek().type === 'num') {
                const value = this.peek().value;
                this.advance();

                return { t: 'num', v: -Number(value) };
            }

            return { t: 'neg', e: this.parsePrimary() };
        }

        if (this.at('(')) {
            this.advance();
            const expr = this.parseOr();
            this.eat(')');

            return expr;
        }

        if (this.isKeyword('not')) {
            this.advance();
            this.eat('(');
            const expr = this.parseOr();
            this.eat(')');

            return { t: 'not', e: expr };
        }

        if (token.type === 'num') {
            this.advance();

            return { t: 'num', v: Number(token.value) };
        }

        if (token.type === 'str') {
            this.advance();

            return { t: 'str', v: token.value.slice(1, -1) };
        }

        if (token.type === 'name') {
            const name = token.value;

            if (name === 'null') {
                this.advance();

                return { t: 'null' };
            }

            if (name === 'true' || name === 'false') {
                this.advance();

                return { t: 'bool', v: name === 'true' };
            }

            // FEEL spells some function names with a space, so the name is up to two tokens.
            const fn = this.functionName(name);
            if (fn !== null) {
                this.advance();
                if (fn.includes(' ')) {
                    this.advance();
                }

                return { t: 'call', fn, args: this.arguments() };
            }

            if (name === 'today' || name === 'now') {
                this.advance();
                this.eat('(');
                this.eat(')');

                return { t: 'call', fn: name, args: [] };
            }

            this.advance();

            return { t: 'id', name };
        }

        throw new FeelError(`Unexpected token "${token.value}"`);
    }
}
