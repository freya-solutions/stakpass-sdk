import {
    MAX_ORDER_LINE_QUANTITY,
    MAX_ORDER_TICKETS,
    MAX_RESERVED_TICKETS_PER_ORDER,
    type PackLine,
    type PartnerPack,
    type PartnerTicket,
    type PromoCode,
    type TicketLine,
} from './types';

export interface Catalog {
    tickets: ReadonlyArray<PartnerTicket>;
    packs?: ReadonlyArray<PartnerPack>;
}

export type CartIssueCode =
    | 'QUANTITY_TOO_HIGH'
    | 'TICKET_NOT_FOUND'
    | 'PACK_NOT_FOUND'
    | 'SALES_CLOSED'
    | 'INSUFFICIENT_STOCK'
    | 'TOO_MANY_TICKETS'
    | 'TOO_MANY_RESERVED_TICKETS'
    | 'EMPTY';

export interface CartIssue {
    code: CartIssueCode;
    /** The ticket or pack concerned, when the issue is about one line. */
    id?: string;
}

export interface CartTotals {
    subtotal: number;
    discount: number;
    total: number;
}

function isWholeNumber(value: number) {
    return Number.isInteger(value) && value > 0;
}

/** What a ticket or pack can still sell, null when unlimited. */
function stockLeft(entry: {
    capacity: number | null;
    soldCount: number;
    reservedCount?: number;
    remaining?: number | null;
}) {
    if (entry.remaining !== undefined) {
        return entry.remaining;
    }
    return entry.capacity === null
        ? null
        : Math.max(entry.capacity - entry.soldCount - (entry.reservedCount ?? 0), 0);
}

/**
 * What each pack line can still sell. A pack line also takes `quantity` of each of its tickets:
 * packs, in cart order, draw on the tickets left before the ticket lines do.
 */
function drawPackStock(
    packLines: Map<string, number>,
    catalog: Catalog,
    ticketsLeft: Map<string, number | null>,
) {
    const packsLeft = new Map<string, number | null>();
    for (const [packId, quantity] of packLines) {
        const pack = catalog.packs?.find((candidate) => candidate.id === packId);
        if (pack === undefined) {
            continue;
        }
        const packLeft = pack.items.reduce<number | null>((min, item) => {
            const left = ticketsLeft.get(item.ticketId) ?? null;
            if (left === null) {
                return min;
            }
            const packs = Math.floor(left / item.quantity);
            return min === null ? packs : Math.min(min, packs);
        }, stockLeft(pack));
        packsLeft.set(packId, packLeft);
        // An over-quantity pack is reported on its own line; it takes only what is left.
        const taken = packLeft === null ? quantity : Math.min(quantity, packLeft);
        for (const item of pack.items) {
            const left = ticketsLeft.get(item.ticketId) ?? null;
            if (left !== null) {
                ticketsLeft.set(item.ticketId, left - item.quantity * taken);
            }
        }
    }

    return packsLeft;
}

function lineIssues({
    missing,
    id,
    quantity,
    entry,
    left,
}: {
    missing: 'TICKET_NOT_FOUND' | 'PACK_NOT_FOUND';
    id: string;
    quantity: number;
    entry: { id: string; salesOpen?: boolean } | undefined;
    left: number | null;
}): Array<CartIssue> {
    if (!entry) {
        return [{ code: missing, id }];
    }
    const issues: Array<CartIssue> = [];
    if (quantity > MAX_ORDER_LINE_QUANTITY) {
        issues.push({ code: 'QUANTITY_TOO_HIGH', id });
    }
    if (entry.salesOpen === false) {
        issues.push({ code: 'SALES_CLOSED', id });
    }
    if (left !== null && left < quantity) {
        issues.push({ code: 'INSUFFICIENT_STOCK', id });
    }

    return issues;
}

/**
 * A basket kept in memory. It prepares what `orders.create` takes and shows an indicative total. The
 * backend stays the authority: it re-checks stock and prices, and adds the fees to the amount.
 */
export class Cart {
    private readonly tickets = new Map<string, number>();
    private readonly packs = new Map<string, number>();

    constructor(initial: { tickets?: Array<TicketLine>; packs?: Array<PackLine> } = {}) {
        for (const line of initial.tickets ?? []) {
            this.setTicket(line.ticketId, line.quantity);
        }
        for (const line of initial.packs ?? []) {
            this.setPack(line.ticketPackId, line.quantity);
        }
    }

    addTicket(ticketId: string, quantity = 1) {
        return this.setTicket(ticketId, (this.tickets.get(ticketId) ?? 0) + quantity);
    }

    addPack(ticketPackId: string, quantity = 1) {
        return this.setPack(ticketPackId, (this.packs.get(ticketPackId) ?? 0) + quantity);
    }

    /** A quantity of 0 or less removes the line. */
    setTicket(ticketId: string, quantity: number) {
        return this.set(this.tickets, ticketId, quantity);
    }

    setPack(ticketPackId: string, quantity: number) {
        return this.set(this.packs, ticketPackId, quantity);
    }

    removeTicket(ticketId: string) {
        this.tickets.delete(ticketId);

        return this;
    }

    removePack(ticketPackId: string) {
        this.packs.delete(ticketPackId);

        return this;
    }

    clear() {
        this.tickets.clear();
        this.packs.clear();

        return this;
    }

    isEmpty() {
        return this.tickets.size === 0 && this.packs.size === 0;
    }

    /** Lines as they are sent: spread it into `orders.create({ buyer, ...cart.toOrderItems() })`. */
    toOrderItems() {
        return {
            tickets: [...this.tickets].map(([ticketId, quantity]) => ({ ticketId, quantity })),
            packs: [...this.packs].map(([ticketPackId, quantity]) => ({ ticketPackId, quantity })),
        };
    }

    /** Tickets the buyer receives, packs expanded. */
    ticketCount(catalog: Catalog) {
        let count = 0;
        for (const quantity of this.tickets.values()) {
            count += quantity;
        }
        for (const [packId, quantity] of this.packs) {
            const pack = catalog.packs?.find((candidate) => candidate.id === packId);
            for (const item of pack?.items ?? []) {
                count += item.quantity * quantity;
            }
        }

        return count;
    }

    /**
     * Tickets the order would hold while unpaid: those of ticket types and packs with a limited
     * quantity, packs expanded. At most `MAX_RESERVED_TICKETS_PER_ORDER`.
     */
    reservedTicketCount(catalog: Catalog) {
        const capped = (ticketId: string) =>
            (catalog.tickets.find((candidate) => candidate.id === ticketId)?.capacity ?? null) !==
            null;
        let count = 0;
        for (const [ticketId, quantity] of this.tickets) {
            count += capped(ticketId) ? quantity : 0;
        }
        for (const [packId, quantity] of this.packs) {
            const pack = catalog.packs?.find((candidate) => candidate.id === packId);
            for (const item of pack?.items ?? []) {
                count +=
                    pack?.capacity !== null || capped(item.ticketId) ? item.quantity * quantity : 0;
            }
        }

        return count;
    }

    /** Indicative amounts before fees. Unknown ids count for 0: `validate` reports them. */
    totals(
        catalog: Catalog,
        promo?: Pick<PromoCode, 'discountType' | 'discountValue'>,
    ): CartTotals {
        let subtotal = 0;
        for (const [ticketId, quantity] of this.tickets) {
            const ticket = catalog.tickets.find((candidate) => candidate.id === ticketId);
            subtotal += (ticket?.effectivePrice ?? 0) * quantity;
        }
        for (const [packId, quantity] of this.packs) {
            const pack = catalog.packs?.find((candidate) => candidate.id === packId);
            subtotal += (pack?.price ?? 0) * quantity;
        }
        let discount = 0;
        if (promo?.discountType === 'PERCENTAGE') {
            discount = Math.round((subtotal * promo.discountValue) / 100);
        } else if (promo?.discountType === 'FIXED') {
            discount = promo.discountValue;
        }
        discount = Math.min(Math.max(discount, 0), subtotal);

        return { subtotal, discount, total: subtotal - discount };
    }

    /** Problems the backend would reject, found before the call. Empty means nothing obvious. */
    validate(catalog: Catalog): Array<CartIssue> {
        const issues: Array<CartIssue> = [];
        if (this.isEmpty()) {
            return [{ code: 'EMPTY' }];
        }
        const ticketsLeft = new Map(
            catalog.tickets.map((ticket) => [ticket.id, stockLeft(ticket)]),
        );
        const packsLeft = drawPackStock(this.packs, catalog, ticketsLeft);
        for (const [ticketId, quantity] of this.tickets) {
            const ticket = catalog.tickets.find((candidate) => candidate.id === ticketId);
            issues.push(
                ...lineIssues({
                    missing: 'TICKET_NOT_FOUND',
                    id: ticketId,
                    quantity,
                    entry: ticket,
                    left: ticketsLeft.get(ticketId) ?? null,
                }),
            );
        }
        for (const [packId, quantity] of this.packs) {
            const pack = catalog.packs?.find((candidate) => candidate.id === packId);
            issues.push(
                ...lineIssues({
                    missing: 'PACK_NOT_FOUND',
                    id: packId,
                    quantity,
                    entry: pack,
                    left: packsLeft.get(packId) ?? null,
                }),
            );
        }
        if (this.ticketCount(catalog) > MAX_ORDER_TICKETS) {
            issues.push({ code: 'TOO_MANY_TICKETS' });
        }
        if (this.reservedTicketCount(catalog) > MAX_RESERVED_TICKETS_PER_ORDER) {
            issues.push({ code: 'TOO_MANY_RESERVED_TICKETS' });
        }

        return issues;
    }

    private set(lines: Map<string, number>, id: string, quantity: number) {
        if (quantity <= 0) {
            lines.delete(id);
        } else if (isWholeNumber(quantity)) {
            lines.set(id, quantity);
        } else {
            throw new RangeError('A quantity must be a whole number');
        }

        return this;
    }
}

export function createCart(initial?: ConstructorParameters<typeof Cart>[0]) {
    return new Cart(initial);
}
