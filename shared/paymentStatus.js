// The words for each payment status code wimblo_crm_payment_status returns, for dues and for gifts.
const words={
 unpaid:['Not paid','No payment linked'],
 part_paid:['Part paid',null],
 paid:['Paid','Payment linked'],
 refund_due:['Holding more than is owed','Payments holds more than the gift amount'],
 nothing_due:['Nothing owed','Nothing owed'],
 settled_zero:['Settled, nothing held','Settled, nothing held'],
 disputed:['Payment disputed','Payment disputed'],
 review:['Payment needs review','Payments holds less than the gift amount: needs review'],
 unavailable:['Payment status unavailable','Payment status unavailable']
};
export const PAYMENT_STATUS_CODES=Object.freeze(Object.keys(words));
// `giftWord` is the organization's own word for a gift.
export function paymentStatusWords(kind,code,giftWord='gift'){
 const text=Object.hasOwn(words,code)?words[code][kind==='gift'?1:0]:null;
 return text&&kind==='gift'?text.replace('the gift amount',`the ${giftWord} amount`):text;
}
