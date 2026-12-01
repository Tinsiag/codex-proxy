"""Optional end-to-end smoke test against the ephemeral synthetic fixture."""
import sys
from openai import OpenAI
from playwright.sync_api import sync_playwright

base, key = sys.argv[1:]
sdk = OpenAI(base_url=base + "/v1", api_key=key)
assert sdk.responses.create(model="test-model", input="Python").output_text == "OK"
with sync_playwright() as pw:
    browser = pw.chromium.launch(channel="msedge", headless=True)
    page = browser.new_page()
    errors = []
    page.on("pageerror", lambda exc: errors.append(str(exc)))
    page.goto(base + "/admin")
    page.get_by_label("管理密码").fill("mock-password-test")
    page.get_by_role("button", name="登录", exact=True).click()
    page.get_by_text("分组用量").wait_for()
    assert page.get_by_role("button", name="模型价格").count() == 0
    for section, marker in [("用户与密钥", "生成 API Key"), ("渠道", "Continue with ChatGPT"), ("请求日志", "查看")]:
        page.get_by_role("button", name=section, exact=True).click()
        page.get_by_text(marker, exact=True).first.wait_for()
    page.get_by_role("button", name="查看").first.click()
    page.get_by_role("dialog").get_by_text("请求正文").wait_for()
    assert "Python" in page.get_by_role("dialog").inner_text()
    assert "估算费用" not in page.get_by_role("dialog").inner_text()
    page.keyboard.press("Escape")
    assert not page.get_by_role("dialog").is_visible()
    page.set_viewport_size({"width": 390, "height": 844})
    assert page.evaluate("document.documentElement.scrollWidth === innerWidth")
    first_row = page.locator("tbody tr").first
    assert first_row.evaluate("element => getComputedStyle(element).display") == "grid"
    first_row.get_by_role("button", name="查看").click()
    page.get_by_role("dialog").get_by_text("请求正文").wait_for()
    assert not errors, errors
    browser.close()
print("Browser and Python SDK passed")
