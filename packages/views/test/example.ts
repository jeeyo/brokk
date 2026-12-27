// The addendum's example view ("The render tool"), shared by the tests.
export const EXAMPLE_EXPRESS = [
  "root = List([heading, plans])",
  'heading = Text("แผนสัปดาห์นี้", variant="heading")',
  'plans = Table(columns=["วัน", "แผน"], rows=[["เสาร์ 21 พ.ย.", "กินข้าวกับแม่"], ["อาทิตย์ 22 พ.ย.", "ตลาดนัด"]])',
].join("\n");
