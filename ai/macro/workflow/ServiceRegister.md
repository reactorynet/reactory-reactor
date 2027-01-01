# Service Register Macro
The Service Register Macro provides two capabilities.

1. list - the list macro will list all the services registered with this instance.
2. get - gets an instance of a service. If a list of arguments are provided the instance be executed with the given paramters.

## Usage
@svc(list) - lists services
@svc(get) - returns a service instance
@svc(get, feature, param1, param2) - executes the feature provided by the service and passes the parameters through.
## What can be called
A method runs with your own access, and only if you could reach it through that service's own door:

- Workflow service reads (`core.ReactoryWorkflowService@1.0.0`) such as `getWorkflows`, `getWorkflowInstance`
  and `getWorkflowHistory` are allowed with the same roles as the GraphQL field that calls them, and the
  workflow access rules decide what you see.
- The workflow, workflow access, keychain and archive services, and this module's services that act on
  workflows, runs, tools or files, can only be reached through those reads, whatever your roles. Start,
  control, schedule and change workflows with the workflow tools.
- Every other method of every other service needs a platform role (SYSADMIN or SYSTEM) on your user record.
- A service is resolved only if you may call at least one of its methods. Only a service's own methods can
  be called, and services are always built as their own door builds them.
