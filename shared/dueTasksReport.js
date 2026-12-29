// The home page's list of unfinished follow-ups due by a date, shared by the server read and the synthetic evaluation.
export const dueTasksDefinition=through=>({dataset:'tasks',columns:['title','status','dueAt'],
 filters:[{field:'dueAt',operator:'lte',value:through},{field:'status',operator:'neq',value:'completed'},{field:'status',operator:'neq',value:'cancelled'}],
 sort:{field:'dueAt',direction:'asc'}});
