"""合成的已启用模型，首页选择仅写隔离页内草稿，验证模型列表、分组与滑块，无用户凭据。"""
from menu_fixture import open_shell,expect

def model(i,provider=1):
    return dict(id=i,name=f"示例模型 {i:04}",provider_id=provider,provider_name=f"示例组 {provider}",
        provider_active=True,provider_sort_order=provider,provider="openai",api_format="openai",
        is_active=True,is_multimodal=i%3==1,context_window=128000,
        reasoning_efforts=["low","medium","high"] if provider==1 else [],source_type="manual",has_api_key=False)

def api(path,q):
    if path=="/api/models":
        return [model(i) for i in range(1,1201)]+[model(1201,2),dict(model(1202,3),provider_active=False),
            dict(model(1203,4),is_active=False)]
    if path=="/api/providers":
        return [dict(id=i,name=f"示例组 {i}",api_format="openai",sort_order=i,is_active=i!=3) for i in range(1,5)]

with open_shell(api) as c:
    page=c.page
    opener=c.composer.locator(".cc-model-chip")
    popup=page.locator(".cc-model-pop")
    group=popup.locator(".cc-mp-prov-row")
    targets=popup.locator(".wb-mp-options")
    models=targets.get_by_role("option")
    selected=targets.locator('[aria-selected=true]')
    expect(opener).to_contain_text("示例模型 0001")
    opener.click()
    expect(selected).to_contain_text("视觉")
    expect(selected).to_have_attribute("aria-setsize","1200")
    assert models.count()<35
    selected.press("End")
    tail=targets.locator('[data-choice="1199"]')
    expect(tail).to_be_focused()
    expect(tail).to_be_in_viewport()
    page.keyboard.press("ArrowUp")
    expect(targets.locator('[data-choice="1198"]')).to_be_focused()
    page.keyboard.press("Home")
    expect(selected).to_be_in_viewport()
    expect(selected).to_be_focused()
    expect(opener).to_contain_text("示例模型 0001")
    page.screenshot(path=str(c.out/"models.png"))
    group.press("ArrowRight")
    providers=page.locator(".wb-provider-list")
    options=providers.get_by_role("menuitemradio")
    expect(options).to_have_count(2)
    expect(options.first).to_be_focused()
    page.keyboard.press("ArrowDown")
    expect(options.last).to_be_focused()
    page.keyboard.press("Enter")
    expect(providers).to_be_hidden()
    expect(models).to_have_count(1)
    expect(models.first).to_contain_text("示例模型 1201")
    expect(opener).to_contain_text("示例模型 0001")
    models.first.click()
    expect(popup).to_be_hidden()
    expect(opener).to_contain_text("示例模型 1201")
    opener.click()
    expect(selected).to_contain_text("示例模型 1201")
    expect(popup.locator(".cc-mp-effort")).to_have_count(0)
    group.press("ArrowRight")
    options.first.click()
    targets.locator('[data-choice="0"]').click()
    expect(opener).to_contain_text("示例模型 0001")
    page.set_viewport_size({"width":640,"height":660})
    page.wait_for_timeout(450)
    opener.click()
    expect(popup.locator(".cc-mp-effort")).to_be_visible()
    slider=popup.get_by_role("slider")
    slider.press("Home")
    expect(slider).to_have_attribute("aria-valuenow","0")
    expect(slider).to_be_focused()
    slider.press("ArrowRight")
    expect(slider).to_have_attribute("aria-valuenow","1")
    slider.press("End")
    expect(slider).to_have_attribute("aria-valuenow","2")
    expect(popup).to_be_visible()
    page.screenshot(path=str(c.out/"models-640.png"))
    assert popup.evaluate("""e=>{const b=e.getBoundingClientRect();
      return b.top>=0 && b.left>=0 && b.right<=innerWidth+1 && b.bottom<=innerHeight+1}""")
    page.keyboard.press("Escape")
    expect(popup).to_be_hidden()
    print("1200 projected model records, bounded DOM, keyboard Home/End, disabled groups filtered, only explicit selection changes draft",flush=True)
