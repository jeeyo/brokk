-- Ten Thai notes, each with the three-word phrase it is searched by.
-- Thai is written without spaces between words; the phrase is copied from
-- the note's text exactly.
DROP TABLE IF EXISTS notes;
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE TABLE notes (id int PRIMARY KEY, body text NOT NULL, phrase text NOT NULL);
INSERT INTO notes VALUES
 (1,  'พรุ่งนี้แม่จะไปตลาดนัดตอนเช้าเพื่อซื้อผักและผลไม้',        'ไปตลาดนัดตอนเช้า'),
 (2,  'ประชุมครอบครัวเรื่องงานบวชของน้องชายวันเสาร์หน้า',          'งานบวชของน้องชาย'),
 (3,  'อย่าลืมจ่ายค่าไฟฟ้าก่อนวันที่ยี่สิบห้านะ',                  'จ่ายค่าไฟฟ้าก่อน'),
 (4,  'เพื่อนชวนไปกินข้าวมันไก่ที่ร้านเจ้าเก่าแถวสีลม',            'ไปกินข้าวมันไก่'),
 (5,  'คุณยายนัดหมอที่โรงพยาบาลศิริราชวันพฤหัสบดี',               'หมอที่โรงพยาบาล'),
 (6,  'ทริปเชียงใหม่ปีใหม่นี้ต้องจองตั๋วเครื่องบินล่วงหน้า',        'จองตั๋วเครื่องบิน'),
 (7,  'ลูกพี่ลูกน้องจะแต่งงานเดือนธันวาคมที่ขอนแก่น',             'แต่งงานเดือนธันวาคม'),
 (8,  'ช่วยรับพัสดุแทนหน่อยถ้าบุรุษไปรษณีย์มาตอนบ่าย',            'รับพัสดุแทน'),
 (9,  'กลุ่มเพื่อนมัธยมจะจัดงานเลี้ยงรุ่นที่โรงแรมริมแม่น้ำ',        'จัดงานเลี้ยงรุ่น'),
 (10, 'คืนนี้ฝนตกหนักมากระวังน้ำท่วมถนนหน้าบ้าน',                 'ระวังน้ำท่วมถนน');
CREATE INDEX notes_body_trgm ON notes USING gin (body gin_trgm_ops);
ANALYZE notes;
