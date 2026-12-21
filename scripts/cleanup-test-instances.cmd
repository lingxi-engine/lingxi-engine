@echo off
chcp 65001 >nul
echo ============================================
echo  清理灵犀测试实例（保留 3456 主引擎）
echo  将结束占用以下端口的 node 进程：
echo  3461 3462 3463 3471 3472 3481 3482 3491 3492
echo ============================================
echo.
for %%P in (3461 3462 3463 3471 3472 3481 3482 3491 3492) do (
  for /f "tokens=5" %%a in ('netstat -ano ^| findstr ":%%P " ^| findstr LISTENING') do (
    echo [kill] port %%P  pid %%a
    taskkill /F /T /PID %%a >nul 2>&1
  )
)
echo.
echo ---- 清理后仍在监听的 34xx 端口 ----
netstat -ano | findstr LISTENING | findstr ":34"
echo.
echo 6 秒后自动关闭（主引擎 3456 不受影响）
timeout /t 6 >nul
