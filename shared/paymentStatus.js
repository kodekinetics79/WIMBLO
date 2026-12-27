// The words for each payment status code wimblo_crm_payment_status returns, for dues and for gifts.
const words={
 unpaid:['Not paid','No payment linked'],
 part_paid:['Part paid',null],
 paid:['Paid','Payment linked'],
 refund_due:['Holding more than is owed','Holding more than the gift amount'],
 nothing_due:['Nothing owed','Nothing owed'],
 settled_zero:['Settled, nothing held','Settled, nothing held'],
 disputed:['Payment disputed','Payment disputed'],
 review:['Payment needs review','Payment refunded or lost: needs review'],
 unavailable:['Payment status unavailable','Payment status unavailable']
};
export const PAYMENT_STATUS_CODES=Object.freeze(Object.keys(words));
export function paymentStatusWords(kind,code){
 return Object.hasOwn(words,code)?words[code][kind==='gift'?1:0]:null;
}
