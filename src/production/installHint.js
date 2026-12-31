// What to tell someone about adding Wimblo to their phone's home screen, or null to say nothing.
export function installHint({userAgent,touch,narrow,installed,dismissed,canPrompt}){
 if(!touch||!narrow||installed||dismissed)return null;
 if(canPrompt)return {text:'Keep Wimblo on your home screen, so it opens like an app.',button:true};
 if(/iPhone|iPad|iPod|Macintosh/.test(userAgent))return {text:'Keep Wimblo on your home screen: tap the Share button, then “Add to Home Screen”.',button:false};
 return {text:'Keep Wimblo on your home screen: open your browser menu, then tap “Add to Home screen”.',button:false};
}
