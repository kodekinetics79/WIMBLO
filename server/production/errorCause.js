// Error messages can quote rejected row values (PostgreSQL 22P02 does), so logs and job rows keep identifiers only.
const identifier=(key,value)=>/^[A-Za-z0-9_]{1,64}$/.test(value??'')?{[key]:value}:{};
export const cause=error=>({...identifier('code',error?.code),...identifier('errorClass',error?.name==='Error'?null:error?.name),...identifier('pgCode',error?.detail?.pgCode),...identifier('constraint',error?.detail?.constraint??error?.constraint??error?.cause?.constraint)});
// One line for a process that could not start or stop. It always names at least the error class.
// An error marked `configuration` is this product's own fixed text, naming settings and never their values.
export const fatal=(prefix,error)=>`${prefix}: ${error?.configuration===true?error.message:JSON.stringify({errorClass:'Error',...cause(error)})}\n`;
