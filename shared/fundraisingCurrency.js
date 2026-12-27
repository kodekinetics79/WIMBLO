// Fundraising and grants store and show hundredths, so only two-decimal currencies can be chosen.
// ISO 4217 codes whose minor unit is not two decimals, including those with none defined. Fixed here because
// platform formatting data (Intl) shows no decimals for currencies ISO gives two, and differs between engines.
const NOT_TWO_DECIMALS=new Set([
 'BIF','CLP','DJF','GNF','ISK','JPY','KMF','KRW','PYG','RWF','UGX','UYI','VND','VUV','XAF','XOF','XPF', // none
 'BHD','IQD','JOD','KWD','LYD','OMR','TND', // three
 'CLF','UYW', // four
 'XAG','XAU','XBA','XBB','XBC','XBD','XDR','XPD','XPT','XSU','XTS','XUA','XXX' // not applicable
]);
const known=new Set(Intl.supportedValuesOf('currency'));

export const TWO_DECIMAL_CURRENCY='Choose a currency that uses two decimal places.';
export const hasNoTwoDecimals=code=>NOT_TWO_DECIMALS.has(code);
export const isTwoDecimalCurrency=code=>known.has(code)&&!NOT_TWO_DECIMALS.has(code);
