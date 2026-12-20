import { describe, expect, it } from 'vitest';
import { createCart, type PartnerPack, type PartnerTicket } from '../src';

const ticket = (overrides: Partial<PartnerTicket> = {}): PartnerTicket => ({
    id: 't1',
    title: 'Standard',
    description: null,
    price: 5000,
    discountPrice: null,
    discountStartsAt: null,
    discountEndsAt: null,
    effectivePrice: 5000,
    originalPrice: null,
    discountPercent: 0,
    capacity: 100,
    soldCount: 10,
    reservedCount: 0,
    type: 'NORMAL',
    salesOpen: true,
    allowMultiplePerBuyer: false,
    position: 0,
    ...overrides,
});

const pack: PartnerPack = {
    id: 'p1',
    title: 'Duo',
    description: null,
    price: 9000,
    capacity: null,
    soldCount: 0,
    reservedCount: 0,
    items: [{ id: 'i1', quantity: 2, ticketId: 't1' }],
};

describe('cart', () => {
    it('adds, sets and removes lines', () => {
        const cart = createCart().addTicket('t1').addTicket('t1', 2).addPack('p1');
        expect(cart.toOrderItems()).toStrictEqual({
            tickets: [{ ticketId: 't1', quantity: 3 }],
            packs: [{ ticketPackId: 'p1', quantity: 1 }],
        });
        cart.setTicket('t1', 0).removePack('p1');
        expect(cart.isEmpty()).toBe(true);
    });

    it('rejects a quantity that is not a whole number', () => {
        expect(() => createCart().addTicket('t1', 1.5)).toThrow(RangeError);
    });

    it('computes totals and discounts', () => {
        const catalog = { tickets: [ticket()], packs: [pack] };
        const cart = createCart({
            tickets: [{ ticketId: 't1', quantity: 2 }],
            packs: [{ ticketPackId: 'p1', quantity: 1 }],
        });
        expect(cart.totals(catalog)).toStrictEqual({
            subtotal: 19_000,
            discount: 0,
            total: 19_000,
        });
        expect(
            cart.totals(catalog, { discountType: 'PERCENTAGE', discountValue: 10 }),
        ).toStrictEqual({
            subtotal: 19_000,
            discount: 1900,
            total: 17_100,
        });
        expect(cart.totals(catalog, { discountType: 'FIXED', discountValue: 50_000 }).total).toBe(
            0,
        );
    });

    it('prices a discounted ticket at its effective price', () => {
        const discounted = ticket({
            discountPrice: 3000,
            effectivePrice: 3000,
            originalPrice: 5000,
            discountPercent: 40,
        });
        const cart = createCart({ tickets: [{ ticketId: 't1', quantity: 2 }] });
        expect(cart.totals({ tickets: [discounted] })).toStrictEqual({
            subtotal: 6000,
            discount: 0,
            total: 6000,
        });
    });

    it('counts the tickets a pack holds', () => {
        const cart = createCart({
            tickets: [{ ticketId: 't1', quantity: 1 }],
            packs: [{ ticketPackId: 'p1', quantity: 3 }],
        });
        expect(cart.ticketCount({ tickets: [ticket()], packs: [pack] })).toBe(7);
    });

    it('reports what the backend would reject', () => {
        const catalog = {
            tickets: [ticket({ id: 't1', capacity: 12 }), ticket({ id: 't2', salesOpen: false })],
            packs: [pack],
        };
        expect(createCart().validate(catalog)).toStrictEqual([{ code: 'EMPTY' }]);

        const cart = createCart({
            tickets: [
                { ticketId: 't1', quantity: 5 },
                { ticketId: 't2', quantity: 1 },
                { ticketId: 'gone', quantity: 1 },
            ],
            packs: [{ ticketPackId: 'nope', quantity: 1 }],
        });
        expect(cart.validate(catalog)).toStrictEqual([
            { code: 'INSUFFICIENT_STOCK', id: 't1' },
            { code: 'SALES_CLOSED', id: 't2' },
            { code: 'TICKET_NOT_FOUND', id: 'gone' },
            { code: 'PACK_NOT_FOUND', id: 'nope' },
        ]);
    });

    it('checks stock on remaining when the API sends it', () => {
        const catalog = { tickets: [ticket({ remaining: 1 })], packs: [] };
        expect(createCart().addTicket('t1', 2).validate(catalog)).toStrictEqual([
            { code: 'INSUFFICIENT_STOCK', id: 't1' },
        ]);
        const unlimited = { tickets: [ticket({ capacity: 1, remaining: null })], packs: [] };
        expect(createCart().addTicket('t1', 5).validate(unlimited)).toStrictEqual([]);
    });

    it('bounds a pack by the stock of its tickets', () => {
        const catalog = { tickets: [ticket({ capacity: 13 })], packs: [pack] };
        expect(createCart().addPack('p1', 2).validate(catalog)).toStrictEqual([
            { code: 'INSUFFICIENT_STOCK', id: 'p1' },
        ]);
        expect(createCart().addPack('p1', 1).validate(catalog)).toStrictEqual([]);
        const sent = { tickets: [ticket()], packs: [{ ...pack, remaining: 0 }] };
        expect(createCart().addPack('p1', 1).validate(sent)).toStrictEqual([
            { code: 'INSUFFICIENT_STOCK', id: 'p1' },
        ]);
    });

    it('takes the tickets of the packs in the cart off the stock left', () => {
        const catalog = {
            tickets: [ticket({ remaining: 5 })],
            packs: [pack, { ...pack, id: 'p2' }],
        };
        expect(createCart().addPack('p1', 2).addTicket('t1', 1).validate(catalog)).toStrictEqual(
            [],
        );
        expect(createCart().addPack('p1', 2).addTicket('t1', 2).validate(catalog)).toStrictEqual([
            { code: 'INSUFFICIENT_STOCK', id: 't1' },
        ]);
        expect(createCart().addPack('p1', 2).addPack('p2', 1).validate(catalog)).toStrictEqual([
            { code: 'INSUFFICIENT_STOCK', id: 'p2' },
        ]);
    });

    it('flags only the pack when a pack asks for more than is left', () => {
        const catalog = { tickets: [ticket({ remaining: 5 })], packs: [pack] };
        expect(createCart().addPack('p1', 3).addTicket('t1', 1).validate(catalog)).toStrictEqual([
            { code: 'INSUFFICIENT_STOCK', id: 'p1' },
        ]);
    });

    it('flags a line or an order that is too big', () => {
        const catalog = { tickets: [ticket({ capacity: null })], packs: [] };
        expect(createCart().addTicket('t1', 101).validate(catalog)).toContainEqual({
            code: 'QUANTITY_TOO_HIGH',
            id: 't1',
        });
        const many = createCart().addTicket('t1', 100);
        const second = {
            tickets: [ticket({ id: 't1', capacity: null }), ticket({ id: 't2', capacity: null })],
            packs: [],
        };
        many.addTicket('t2', 100).addTicket('t3', 1);
        expect(many.validate(second)).toContainEqual({ code: 'TOO_MANY_TICKETS' });
    });
});
