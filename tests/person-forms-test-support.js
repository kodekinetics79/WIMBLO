// The person page shows a form only after its button is pressed. This presses the named buttons, or all of them.
export function openForms(tree,...keys){
 const buttons=[];
 const walk=node=>{if(Array.isArray(node))return node.forEach(walk);if(!node||typeof node!=='object')return;if(node.props?.['data-action'])buttons.push(node);walk(node.props?.children);};
 walk(tree);
 for(const button of buttons)if(!keys.length||keys.includes(button.props['data-action']))button.props.onClick();
}
