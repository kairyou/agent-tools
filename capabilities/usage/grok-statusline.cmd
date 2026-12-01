@echo off
rem Grok runs this command in the workspace. Resolve Node only through PATH.
for %%I in (node.exe) do if not "%%~$PATH:I"=="" "%%~$PATH:I" "%~dp0grok-statusline.mjs"
