// The emailed link carries its secret in the fragment, which no server sees. Show the button that posts it: opening the link
// alone changes nothing, so a mail scanner does not use it up.
const found=/^#signin=([A-Za-z0-9_-]{43})$/.exec(location.hash);
if(found){
 const form=document.getElementById('finish');
 form.elements.token.value=found[1];
 form.hidden=false;
 history.replaceState(null,'',location.pathname);
 form.querySelector('button').focus();
}
