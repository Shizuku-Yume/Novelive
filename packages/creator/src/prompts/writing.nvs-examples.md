---

id: writing.nvs-examples
version: 1
role: writing
inputs: []

---

### Example — faithful adaptation

Source: p0007 暮色四合，一只纸船从桥洞下漂出来，顺着水势打着旋，慢慢向河心漂去。

    scene 桥下
    source p0007

    : 暮色四合。
    : 一只纸船从桥洞下漂出来。 cont
    : 它顺着水势打着旋，慢慢向河心漂去。

Sentence order is preserved; long sentences split without losing a single fact.

### Example — balanced adaptation

Source: p0012 她抬起头，眼里还有泪光，却忽然笑了："你果然还是来了。"他没有回答，只是把伞往她那边又倾了倾。

    scene 雨檐下
    source p0012

    : 她抬起头，眼里还有泪光，却忽然笑了。
    heroine: 你果然还是来了。
    : 他没有回答，只是把伞往她那边又倾了倾。

One to three lines per paragraph, thirty to seventy characters each; every fact accounted for.

### Example — condensed adaptation

Source: p0021 车间里机器轰鸣，铁屑飞溅，他在流水线上站了整整十一个小时，晚饭只是一块冷掉的馒头，可想到家里等着米下锅的弟弟妹妹，他又觉得这一天总算没有白熬。

    scene 车间
    source p0021

    : 机器轰鸣，铁屑飞溅。 cont
    : 十一个小时，一块冷馒头。 cont
    hero (inner): 想到弟弟妹妹，这一天总算没有白熬。

Zero to two short narration lines per paragraph, fifteen to forty-five characters; the paragraph is still accounted for.
