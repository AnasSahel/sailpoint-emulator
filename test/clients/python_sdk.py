"""Calls every API method of SailPoint's Python SDK that needs no arguments.

The SDK validates each answer with pydantic, so a missing or mistyped field fails here.
"""

import importlib
import inspect
import pkgutil
import sys
import warnings

import sailpoint
from sailpoint.configuration import Configuration

warnings.filterwarnings("ignore")
configuration = Configuration()
configuration.experimental = True
called, failures = 0, []
# The SDK itself cannot decode text/csv, so this fails on a real tenant as well.
SKIP = {"get_manual_discover_applications_csv_template_v1"}

for package in pkgutil.iter_modules(sailpoint.__path__):
    if not package.ispkg or package.name in ("generic", "nerm", "test"):
        continue
    try:
        api_package = importlib.import_module(f"sailpoint.{package.name}.api")
        client = importlib.import_module(f"sailpoint.{package.name}.api_client").ApiClient(configuration)
    except ModuleNotFoundError:
        continue
    for name, cls in inspect.getmembers(api_package, inspect.isclass):
        api = cls(client)
        for method, function in inspect.getmembers(api, inspect.ismethod):
            if not method.startswith(("get_", "list_")) or method.endswith(("_with_http_info", "_without_preload_content")):
                continue
            required = [p for p in inspect.signature(function).parameters.values() if p.default is p.empty and p.kind is not p.VAR_KEYWORD]
            if required or method in SKIP:
                continue
            called += 1
            try:
                function()
            except Exception as error:  # noqa: BLE001, every kind of failure counts
                failures.append(f"{name}.{method}: {type(error).__name__}: {str(error)[:400]}")

print(f"called {called}, failed {len(failures)}")
print("\n".join(failures))
sys.exit(1 if failures or called < 100 else 0)
