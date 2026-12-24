@echo off
rem fk: Flamekeeper remote access from the command line, see fk.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0fk.ps1" %*
