# Author: Roberto Martin — www.getconnection.us
"""Independent golden oracle (not run by `npm test`).

Computes the expected `valuate` outputs for tests/domain/calc/golden/cases.json from the CONTRACT formulas
(ARC-COST-7/9, ARC-CALC-8/9, ARC-NUM-3/5/6/7/8, ARC-ENT-9) with exact rational arithmetic (fractions.Fraction) —
an implementation that shares no code with the TypeScript engine, so the golden files are a regression oracle rather
than a self-comparison. Regenerate with:  python3 tests/domain/calc/golden/oracle.py
All rates are DEVELOPMENT TEST DATA, not market data.
"""
import hashlib
import json
import re
from fractions import Fraction
from pathlib import Path

WORK_SCALE, PERCENT_SCALE, RATE_MAX_SCALE, MAX_DIGITS = 12, 4, 6, 48
GRAMMAR = re.compile(r'^(-?)(0|[1-9][0-9]*)(?:\.([0-9]+))?$')
DEV_FIXTURE = [('USD', '710.00'), ('EUR', '810.00'), ('MLC', '448.09'), ('CAD', '467.11'), ('MXN', '49.94'), ('ZELLE', '696.83'), ('CLA', '621.90')]


class Fail(Exception):
    def __init__(self, name, code=None):
        super().__init__(name)
        self.name, self.code = name, code


def check_capacity(x: Fraction) -> Fraction:
    """ARC-NUM-2: the exact value (a finite decimal) must fit in 48 significant digits."""
    y = abs(x)
    while y.denominator != 1:
        y *= 10
    unscaled = y.numerator
    while unscaled and unscaled % 10 == 0:
        unscaled //= 10
    if len(str(unscaled)) > MAX_DIGITS:
        raise Fail('NumericRange', 'NUMERIC_RANGE')
    return x


def dec(text: str) -> Fraction:
    m = GRAMMAR.match(text) if isinstance(text, str) else None
    if not m:
        raise Fail('InvalidDecimal', 'INVALID_DECIMAL')
    sign, whole, frac = m.group(1), m.group(2), m.group(3) or ''
    value = Fraction(int(whole + frac), 10 ** len(frac))
    if sign == '-' and value == 0:
        raise Fail('InvalidDecimal', 'INVALID_DECIMAL')
    return check_capacity(-value if sign else value)


def canon(x: Fraction) -> str:
    """ARC-NUM-8 canonical form of a finite decimal."""
    if x == 0:
        return '0'
    sign = '-' if x < 0 else ''
    x = abs(x)
    scale = 0
    while x.denominator != 1:
        x *= 10
        scale += 1
    digits = str(x.numerator)
    if scale:
        digits = digits.rjust(scale + 1, '0')
        whole, frac = digits[:-scale], digits[-scale:].rstrip('0')
        return f'{sign}{whole}.{frac}' if frac else f'{sign}{whole}'
    return f'{sign}{digits}'


def round_int(x: Fraction, mode: str) -> int:
    """ARC-NUM-6: round the exact rational x to an integer; negatives mirror positives."""
    neg = x < 0
    mag = -x if neg else x
    trunc = mag.numerator // mag.denominator
    rem = mag - trunc
    if mode == 'DOWN':
        up = False
    elif mode == 'UP':
        up = rem != 0
    elif mode == 'HALF_UP':
        up = rem >= Fraction(1, 2)
    elif mode == 'HALF_EVEN':
        up = rem > Fraction(1, 2) or (rem == Fraction(1, 2) and trunc % 2 == 1)
    else:
        raise ValueError(mode)
    r = trunc + 1 if up else trunc
    return -r if neg else r


def div(a: Fraction, b: Fraction, scale: int, mode: str) -> Fraction:
    if b == 0:
        raise Fail('DivisionByZero', 'DIVISION_BY_ZERO')
    return check_capacity(Fraction(round_int(a / b * 10 ** scale, mode), 10 ** scale))


def rate_of(table, code):
    if code not in table:
        raise Fail('UnknownCurrency', 'UNKNOWN_CURRENCY')
    text = table[code]
    if text is None:
        raise Fail('MissingRate', 'MISSING_RATE')
    r = dec(text)
    if r <= 0:
        raise Fail('NonPositiveRate', 'NON_POSITIVE_RATE')
    return r


def to_cup(amount, currency, table):
    return amount if currency == 'CUP' else check_capacity(amount * rate_of(table, currency))


def valuate(case):
    inp = case['input']
    table = dict((c, r) for c, r in (DEV_FIXTURE if inp['rates'] == 'DEV_FIXTURE' else [(r['code'], r['cupPerUnit']) for r in inp['rates']]))
    q = int(inp['quantity'])
    if q < 1:
        raise Fail('InvalidQuantity', 'INVALID_QUANTITY')

    def entered(line, subject):
        a = dec(line['amount'])
        if a < 0:
            raise Fail('NegativeAmount', 'NEGATIVE_AMOUNT')
        return a

    p = inp['purchase']
    p_amount = entered(p, 'purchase')
    extras = [(x, entered(x, x['label'])) for x in inp['additionalCosts']]

    def native(amount, basis):
        return check_capacity(amount * q) if basis == 'PER_UNIT' else amount

    p_native = native(p_amount, p['basis'])
    p_cup = to_cup(p_native, p['currency'], table)
    lines = [{'kind': 'PURCHASE', 'basis': p['basis'], 'amount': {'amount': canon(p_amount), 'currency': p['currency']},
              'nativeTotal': {'amount': canon(p_native), 'currency': p['currency']}, 'totalCup': canon(p_cup)}]
    total = p_cup
    for x, a in extras:
        n = native(a, x['basis'])
        c = to_cup(n, x['currency'], table)
        total = check_capacity(total + c)
        lines.append({'kind': 'ADDITIONAL', 'label': x['label'], 'basis': x['basis'], 'amount': {'amount': canon(a), 'currency': x['currency']},
                      'nativeTotal': {'amount': canon(n), 'currency': x['currency']}, 'totalCup': canon(c)})
    unit = div(total, Fraction(q), WORK_SCALE, 'HALF_EVEN')
    current = {'unitCostCup': canon(unit), 'totalCostCup': canon(total), 'breakdown': lines}

    snap = inp['acquisitionRateSnapshot']
    if p['currency'] == 'CUP':
        if snap is not None:
            raise Fail('TypeError')
        hist = p_native
    elif snap is None:
        hist = None
    else:
        s = dec(snap)
        if s <= 0:
            raise Fail('NonPositiveRate', 'NON_POSITIVE_RATE')
        hist = check_capacity(p_native * s)
    historical = {'status': 'UNAVAILABLE'} if hist is None else {'status': 'AVAILABLE', 'basisCup': canon(hist)}

    if hist is None:
        comparison = {'status': 'UNAVAILABLE'}
    else:
        if hist == 0:
            raise Fail('ZeroBase', 'ZERO_BASE')
        delta = p_cup - hist
        comparison = {'status': 'OK', 'deltaCup': canon(delta), 'deltaPercent': canon(div(delta * 100, hist, PERCENT_SCALE, 'HALF_UP'))}

    m, r = inp['margin'], inp['rounding']
    if unit <= 0:
        raise Fail('NonPositiveCost', 'NON_POSITIVE_COST')
    pct = dec(m['percent'])
    if m['mode'] == 'MARKUP_ON_COST':
        if pct < 0 or pct > 10000:
            raise Fail('InvalidMargin', 'INVALID_MARGIN')
        raw = check_capacity(unit * (1 + pct / 100))
    else:
        if pct < 0 or pct >= 100:
            raise Fail('InvalidMargin', 'INVALID_MARGIN')
        raw = div(unit, 1 - pct / 100, WORK_SCALE, 'HALF_EVEN')
    step = dec(r['step'])
    step_scale = len(r['step'].split('.')[1].rstrip('0')) if '.' in r['step'] else 0
    if step <= 0 or step_scale > RATE_MAX_SCALE:
        raise Fail('InvalidRoundingStep', 'INVALID_ROUNDING_STEP')
    price = check_capacity(round_int(raw / step, r['mode']) * step)
    if price <= 0:
        raise Fail('RoundedPriceNotPositive', 'ROUNDED_PRICE_NOT_POSITIVE')
    margin_cup = price - unit
    base = unit if m['mode'] == 'MARKUP_ON_COST' else price
    eff = div(margin_cup * 100, base, PERCENT_SCALE, 'HALF_UP')
    price_out = {'rawPrice': canon(raw), 'price': canon(price), 'marginCup': canon(margin_cup), 'effectiveMarginPercent': canon(eff)}
    return {'historical': historical, 'current': current, 'comparison': comparison, 'price': price_out}


def case(cid, tags, purchase, quantity, snapshot, margin, rounding, extras=(), rates='DEV_FIXTURE'):
    return {
        'id': cid,
        'tags': tags,
        'input': {
            'purchase': {'amount': purchase[0], 'currency': purchase[1], 'basis': purchase[2]},
            'quantity': str(quantity),
            'additionalCosts': [{'label': l, 'amount': a, 'currency': c, 'basis': b} for l, a, c, b in extras],
            'acquisitionRateSnapshot': snapshot,
            'rates': rates if rates == 'DEV_FIXTURE' else [{'code': c, 'cupPerUnit': v} for c, v in rates],
            'margin': {'mode': margin[0], 'percent': margin[1]},
            'rounding': {'mode': rounding[0], 'step': rounding[1]},
        },
    }


MK, MG = 'MARKUP_ON_COST', 'MARGIN_ON_PRICE'
USD730 = [('USD', '730.00'), ('EUR', '810.00'), ('MLC', '448.09')]
CASES = [
    # ARC-NUM-9 seed vectors through the facade
    case('arc-num-9-lot-of-3', ['ARC-NUM-9', 'USD', 'PER_LOT', MK, 'HALF_UP'], ('100', 'USD', 'PER_LOT'), 3, '710.00', (MK, '30'), ('HALF_UP', '1')),
    case('arc-num-9-per-unit-q10', ['ARC-NUM-9', 'USD', 'PER_UNIT', MK, 'HALF_UP'], ('100', 'USD', 'PER_UNIT'), 10, '710.00', (MK, '30'), ('HALF_UP', '1')),
    case('arc-num-9-per-lot-q10', ['ARC-NUM-9', 'USD', 'PER_LOT', MK, 'HALF_UP'], ('1000', 'USD', 'PER_LOT'), 10, '710.00', (MK, '30'), ('HALF_UP', '1')),
    case('arc-num-9-markup-71000', ['ARC-NUM-9', 'USD', MK, 'HALF_UP'], ('100', 'USD', 'PER_LOT'), 1, '710.00', (MK, '30'), ('HALF_UP', '1')),
    case('arc-num-9-margin-half-up-1', ['ARC-NUM-9', 'USD', MG, 'HALF_UP'], ('100', 'USD', 'PER_LOT'), 1, '710.00', (MG, '30'), ('HALF_UP', '1')),
    case('arc-num-9-margin-up-50', ['ARC-NUM-9', 'USD', MG, 'UP'], ('100', 'USD', 'PER_LOT'), 1, '710.00', (MG, '30'), ('UP', '50')),
    case('p04-t04-margin-down-50', ['USD', MG, 'DOWN'], ('100', 'USD', 'PER_LOT'), 1, '710.00', (MG, '30'), ('DOWN', '50')),
    case('p04-t04-markup-71001-up-50', ['USD', 'CUP', MK, 'UP'], ('100', 'USD', 'PER_LOT'), 1, '710.00', (MK, '30'), ('UP', '50'), extras=[('bag', '1', 'CUP', 'PER_LOT')]),
    case('arc-num-9-basis-71000-vs-73000', ['ARC-NUM-9', 'USD', 'rate-up', MK], ('100', 'USD', 'PER_LOT'), 1, '710.00', (MK, '30'), ('HALF_UP', '1'), rates=USD730),
    case('rate-down-negative-delta', ['USD', 'rate-down', MK], ('100', 'USD', 'PER_LOT'), 1, '730.00', (MK, '30'), ('HALF_UP', '1')),
    case('equal-basis-zero-delta', ['USD', 'equal', MK], ('250.50', 'USD', 'PER_UNIT'), 4, '710.00', (MK, '25'), ('HALF_EVEN', '5')),
    # every fixture code as the purchase currency
    case('eur-per-unit-margin-half-even', ['EUR', 'PER_UNIT', MG, 'HALF_EVEN'], ('50', 'EUR', 'PER_UNIT'), 2, '800.00', (MG, '20'), ('HALF_EVEN', '1')),
    case('mlc-per-lot-markup-down', ['MLC', 'PER_LOT', MK, 'DOWN'], ('10', 'MLC', 'PER_LOT'), 1, '440.00', (MK, '15.5'), ('DOWN', '5')),
    case('cad-per-unit-markup-up', ['CAD', 'PER_UNIT', MK, 'UP'], ('1', 'CAD', 'PER_UNIT'), 7, '460.00', (MK, '40'), ('UP', '10')),
    case('mxn-per-lot-margin-up', ['MXN', 'PER_LOT', MG, 'UP'], ('1000', 'MXN', 'PER_LOT'), 25, '50.10', (MG, '35'), ('UP', '5')),
    case('zelle-per-unit-margin-down', ['ZELLE', 'PER_UNIT', MG, 'DOWN'], ('20', 'ZELLE', 'PER_UNIT'), 3, '696.83', (MG, '12.25'), ('DOWN', '1')),
    case('cla-per-lot-markup-half-up', ['CLA', 'PER_LOT', MK, 'HALF_UP'], ('100', 'CLA', 'PER_LOT'), 6, '600.00', (MK, '50'), ('HALF_UP', '50')),
    case('usd-per-unit-margin-half-even-10', ['USD', 'PER_UNIT', MG, 'HALF_EVEN'], ('12.99', 'USD', 'PER_UNIT'), 12, '705.50', (MG, '18'), ('HALF_EVEN', '10')),
    # CUP identity
    case('cup-purchase-basis-is-total', ['CUP', 'PER_LOT', MK, 'HALF_UP'], ('1500.50', 'CUP', 'PER_LOT'), 2, None, (MK, '30'), ('HALF_UP', '1')),
    case('cup-purchase-per-unit-with-eur-extra', ['CUP', 'EUR', 'PER_UNIT', MG, 'UP'], ('3200', 'CUP', 'PER_UNIT'), 5, None, (MG, '25'), ('UP', '100'), extras=[('shipping', '12', 'EUR', 'PER_LOT')]),
    # historical unavailable
    case('historical-unavailable-eur', ['EUR', 'unavailable', MK, 'HALF_UP'], ('50', 'EUR', 'PER_UNIT'), 2, None, (MK, '30'), ('HALF_UP', '1')),
    case('historical-unavailable-with-extras', ['ZELLE', 'CLA', 'unavailable', MG, 'DOWN'], ('75', 'ZELLE', 'PER_LOT'), 3, None, (MG, '40'), ('DOWN', '10'), extras=[('fee', '5', 'CLA', 'PER_UNIT')]),
    # purchase-only comparison despite large extras (ARC-COST-9)
    case('purchase-only-no-extras', ['USD', 'extras-pair', MK, 'HALF_UP'], ('100', 'USD', 'PER_LOT'), 4, '700.00', (MK, '30'), ('HALF_UP', '1')),
    case('purchase-only-large-mixed-extras', ['USD', 'EUR', 'MLC', 'CUP', 'extras-pair', MK, 'HALF_UP'], ('100', 'USD', 'PER_LOT'), 4, '700.00', (MK, '30'), ('HALF_UP', '1'),
         extras=[('shipping', '500', 'EUR', 'PER_LOT'), ('customs', '20', 'MLC', 'PER_UNIT'), ('transport', '1000', 'CUP', 'PER_LOT')]),
    case('mixed-extras-all-codes', ['USD', 'EUR', 'MLC', 'CAD', 'MXN', 'ZELLE', 'CLA', 'CUP', MG, 'HALF_EVEN'], ('40', 'USD', 'PER_UNIT'), 10, '710.00', (MG, '22.5'), ('HALF_EVEN', '0.5'),
         extras=[('a', '5', 'EUR', 'PER_LOT'), ('b', '2.5', 'MLC', 'PER_UNIT'), ('c', '3', 'CAD', 'PER_LOT'), ('d', '100', 'MXN', 'PER_LOT'), ('e', '1', 'ZELLE', 'PER_UNIT'), ('f', '4', 'CLA', 'PER_LOT'), ('g', '250', 'CUP', 'PER_LOT')]),
    case('zero-amount-extra', ['USD', 'EUR', MK, 'HALF_UP'], ('100', 'USD', 'PER_LOT'), 2, '710.00', (MK, '30'), ('HALF_UP', '1'), extras=[('free shipping', '0', 'EUR', 'PER_UNIT')]),
    # rounding modes and steps
    case('half-even-tie-down', ['CUP', MK, 'HALF_EVEN'], ('100', 'CUP', 'PER_LOT'), 1, None, (MK, '25'), ('HALF_EVEN', '10')),
    case('half-up-tie-up', ['CUP', MK, 'HALF_UP'], ('100', 'CUP', 'PER_LOT'), 1, None, (MK, '25'), ('HALF_UP', '10')),
    case('half-even-tie-up', ['CUP', MK, 'HALF_EVEN'], ('100', 'CUP', 'PER_LOT'), 1, None, (MK, '35'), ('HALF_EVEN', '10')),
    case('margin-up-step-5', ['USD', MG, 'UP'], ('100', 'USD', 'PER_LOT'), 1, '710.00', (MG, '30'), ('UP', '5')),
    case('margin-up-step-10', ['USD', MG, 'UP'], ('100', 'USD', 'PER_LOT'), 1, '710.00', (MG, '30'), ('UP', '10')),
    case('margin-half-even-step-1', ['USD', MG, 'HALF_EVEN'], ('100', 'USD', 'PER_LOT'), 1, '710.00', (MG, '30'), ('HALF_EVEN', '1')),
    case('markup-down-step-0.01', ['EUR', MK, 'DOWN'], ('9.99', 'EUR', 'PER_UNIT'), 3, '805.00', (MK, '7.5'), ('DOWN', '0.01')),
    case('negative-realized-margin', ['CUP', MK, 'DOWN'], ('71500', 'CUP', 'PER_LOT'), 1, None, (MK, '0'), ('DOWN', '1000')),
    case('zero-margin-markup-rounded', ['CUP', MK, 'HALF_UP'], ('71000.5', 'CUP', 'PER_LOT'), 1, None, (MK, '0'), ('HALF_UP', '1')),
    case('zero-margin-margin-on-price', ['USD', MG, 'HALF_UP'], ('100', 'USD', 'PER_LOT'), 3, '710.00', (MG, '0'), ('HALF_UP', '0.000001')),
    # quantities and extremes
    case('quantity-1-per-unit', ['MLC', 'PER_UNIT', MK, 'UP'], ('10', 'MLC', 'PER_UNIT'), 1, '448.09', (MK, '10'), ('UP', '1')),
    case('large-quantity-per-unit', ['USD', 'PER_UNIT', 'extreme', MK, 'HALF_UP'], ('0.01', 'USD', 'PER_UNIT'), 1000000, '700.00', (MK, '30'), ('HALF_UP', '1')),
    case('large-quantity-per-lot', ['USD', 'PER_LOT', 'extreme', MK, 'HALF_UP'], ('1000', 'USD', 'PER_LOT'), 1000000, '710.00', (MK, '30'), ('HALF_UP', '0.01')),
    case('extreme-amount-and-rate', ['USD', 'PER_LOT', 'extreme', MK, 'HALF_UP'], ('999999999999.999999', 'USD', 'PER_LOT'), 1, '999999999.999999', (MK, '10000'), ('HALF_UP', '1'), rates=[('USD', '999999999.999999')]),
    case('boundary-margin-99.9999', ['CUP', MG, 'HALF_UP', 'extreme'], ('1', 'CUP', 'PER_LOT'), 1, None, (MG, '99.9999'), ('HALF_UP', '1')),
    case('tiny-rate-per-unit', ['MXN', 'PER_UNIT', 'extreme', MG, 'UP'], ('0.000001', 'MXN', 'PER_UNIT'), 999999, '0.000001', (MG, '50'), ('UP', '0.000001'), rates=[('MXN', '0.000002')]),
    # errors (single fault each)
    case('error-missing-rate', ['error', 'EUR'], ('50', 'EUR', 'PER_LOT'), 1, '810.00', (MK, '30'), ('HALF_UP', '1'), rates=[('USD', '710.00'), ('EUR', None)]),
    case('error-unknown-currency', ['error'], ('50', 'GBP', 'PER_LOT'), 1, '900.00', (MK, '30'), ('HALF_UP', '1')),
    case('error-non-positive-current-rate', ['error', 'USD'], ('50', 'USD', 'PER_LOT'), 1, '710.00', (MK, '30'), ('HALF_UP', '1'), rates=[('USD', '0')]),
    case('error-non-positive-snapshot', ['error', 'USD'], ('50', 'USD', 'PER_LOT'), 1, '0', (MK, '30'), ('HALF_UP', '1')),
    case('error-invalid-quantity', ['error', 'USD'], ('50', 'USD', 'PER_LOT'), 0, '710.00', (MK, '30'), ('HALF_UP', '1')),
    case('error-negative-extra', ['error', 'CUP'], ('50', 'USD', 'PER_LOT'), 1, '710.00', (MK, '30'), ('HALF_UP', '1'), extras=[('discount', '-5', 'CUP', 'PER_LOT')]),
    case('error-margin-100', ['error', MG], ('50', 'USD', 'PER_LOT'), 1, '710.00', (MG, '100'), ('HALF_UP', '1')),
    case('error-markup-over-max', ['error', MK], ('50', 'USD', 'PER_LOT'), 1, '710.00', (MK, '10000.0001'), ('HALF_UP', '1')),
    case('error-step-zero', ['error'], ('50', 'USD', 'PER_LOT'), 1, '710.00', (MK, '30'), ('HALF_UP', '0')),
    case('error-zero-basis-cup', ['error', 'CUP'], ('0', 'CUP', 'PER_LOT'), 1, None, (MK, '30'), ('HALF_UP', '1')),
    case('error-non-positive-cost', ['error', 'USD', 'unavailable'], ('0', 'USD', 'PER_LOT'), 1, None, (MK, '30'), ('HALF_UP', '1')),
    case('error-rounded-price-not-positive', ['error', 'CUP', 'extreme'], ('0.000001', 'CUP', 'PER_LOT'), 1000000, None, (MK, '0'), ('HALF_UP', '0.000001')),
    case('error-invalid-decimal-rate', ['error'], ('50', 'USD', 'PER_LOT'), 1, '710.00', (MK, '30'), ('HALF_UP', '1'), rates=[('USD', '7.1e2')]),
    case('error-numeric-range', ['error', 'extreme'], ('123456789012345678901234567890', 'USD', 'PER_LOT'), 1, '1', (MK, '30'), ('HALF_UP', '1'), rates=[('USD', '123456789012345678.901234')]),
    case('error-cup-with-snapshot', ['error', 'CUP'], ('100', 'CUP', 'PER_LOT'), 1, '1', (MK, '30'), ('HALF_UP', '1')),
]


def stable(value) -> str:
    return json.dumps(value, sort_keys=True, separators=(',', ':'), ensure_ascii=False)


def main():
    out = []
    for c in CASES:
        try:
            c = {**c, 'expected': valuate(c)}
        except Fail as f:
            c = {**c, 'expectedError': {'name': f.name, **({'code': f.code} if f.code else {})}}
        out.append(c)
    canonical = [{'id': c['id'], 'output': c.get('expected', {'error': c.get('expectedError')})} for c in out]
    doc = {
        '_meta': {
            'description': 'golden vectors for valuate(). DEVELOPMENT TEST DATA, not market data. Expected outputs computed by the independent oracle oracle.py (exact rational arithmetic from the contract formulas).',
            'devFixtureRates': [{'code': c, 'cupPerUnit': r} for c, r in DEV_FIXTURE],
            'digest': hashlib.sha256(stable(canonical).encode()).hexdigest(),
        },
        'cases': out,
    }
    path = Path(__file__).with_name('cases.json')
    path.write_text(json.dumps(doc, indent=2, ensure_ascii=False) + '\n')
    print(f'{len(out)} cases, digest {doc["_meta"]["digest"]}')


if __name__ == '__main__':
    main()
