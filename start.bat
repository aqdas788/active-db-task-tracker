@echo off
set NODE_EXE=C:\Users\HP\AppData\Local\Programs\nodejs\node.exe
if exist "%NODE_EXE%" (
  "%NODE_EXE%" "%~dp0server.js"
) else (
  node "%~dp0server.js"
)
