import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, stat, readFile, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ffmpeg from 'ffmpeg-static';
import { catalog, processTool, run, capabilities } from './tool-processors.mjs';

test(
  'media tools produce decodable output, including silent-video joins and alternate formats',
  { timeout: 120000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'suite-media-test-'));
    const signal = AbortSignal.timeout(115000);
    try {
      const video = join(root, 'video.mp4'),
        silent = join(root, 'silent.mp4'),
        audio = join(root, 'audio.wav'),
        image = join(root, 'image.png');
      await run(
        ffmpeg,
        [
          '-v',
          'error',
          '-f',
          'lavfi',
          '-i',
          'testsrc2=size=320x240:rate=15',
          '-f',
          'lavfi',
          '-i',
          'sine=frequency=440:sample_rate=44100',
          '-t',
          '1',
          '-c:v',
          'libx264',
          '-c:a',
          'aac',
          '-y',
          video,
        ],
        { signal },
      );
      await run(ffmpeg, ['-v', 'error', '-i', video, '-an', '-c:v', 'copy', '-y', silent], {
        signal,
      });
      await run(ffmpeg, ['-v', 'error', '-i', video, '-vn', '-y', audio], { signal });
      await run(ffmpeg, ['-v', 'error', '-i', video, '-frames:v', '1', '-y', image], { signal });
      const file = (path) => ({ path, extension: path.split('.').pop() });
      for (const tool of catalog.filter((tool) => tool.engine === 'ffmpeg')) {
        await t.test(`${tool.group}/${tool.id}`, async () => {
          const directory = join(root, `${tool.group}-${tool.id}`);
          await mkdir(directory);
          const settings = Object.fromEntries(tool.fields.map((f) => [f.key, f.default]));
          Object.assign(settings, {
            format: tool.formats[0],
            width: 160,
            height: 120,
            end: 0.8,
            fadeOut: 0.1,
            text: 'Test: 100% [caption]',
            x: 10,
            y: 10,
          });
          const isAudio =
            tool.group === 'audio' || (tool.group === 'convert' && tool.id === 'audio');
          let files = [file(isAudio ? audio : video)];
          if (tool.id === 'merge') files = [file(video), file(silent)];
          if (tool.id === 'joiner') files = [file(audio), file(audio)];
          if (tool.id === 'add-audio') files = [file(video), file(audio)];
          if (tool.id === 'add-image') files = [file(video), file(image)];
          const result = await processTool(tool, files, settings, directory, signal);
          assert.ok((await stat(result.path)).size > 100);
          await run(ffmpeg, ['-v', 'error', '-i', result.path, '-f', 'null', '-'], { signal });
        });
      }
      const tool = catalog.find((tool) => tool.group === 'convert' && tool.id === 'audio');
      for (const format of tool.formats.slice(1))
        await t.test(`audio output ${format}`, async () => {
          const result = await processTool(tool, [file(audio)], { format }, root, signal);
          assert.ok((await stat(result.path)).size > 100);
          await run(ffmpeg, ['-v', 'error', '-i', result.path, '-f', 'null', '-'], { signal });
        });
      const converter = catalog.find((tool) => tool.group === 'convert' && tool.id === 'video');
      for (const format of converter.formats.slice(1))
        await t.test(`video output ${format}`, async () => {
          const result = await processTool(converter, [file(video)], { format }, root, signal);
          assert.ok((await stat(result.path)).size > 100);
          await run(ffmpeg, ['-v', 'error', '-i', result.path, '-f', 'null', '-'], { signal });
        });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test(
  'PDF, image, archive and font tools preserve readable data and reject unsafe archives',
  { timeout: 120000 },
  async (t) => {
    const caps = await capabilities();
    if (!caps['pdf/split'].available) return t.skip('Python dependencies are not installed.');
    const root = await mkdtemp(join(tmpdir(), 'suite-files-test-'));
    const python = process.env['TOOLS_PYTHON'] || '.venv/bin/python';
    const signal = AbortSignal.timeout(115000);
    try {
      await run(
        python,
        [
          '-c',
          `
import fitz, zipfile
from PIL import Image
from pathlib import Path
from fontTools.fontBuilder import FontBuilder
from fontTools.pens.ttGlyphPen import TTGlyphPen
root=Path(r'${root}')
doc=fitz.open()
for i in range(2):
 p=doc.new_page();p.insert_text((40,40),'Test document '+str(i+1))
 for x in [50,150,250]: p.draw_line((x,100),(x,200))
 for y in [100,150,200]: p.draw_line((50,y),(250,y))
 p.insert_text((60,125),'Name');p.insert_text((160,125),'Value');p.insert_text((60,175),'Audio');p.insert_text((160,175),'42')
doc.save(root/'sample.pdf')
Image.new('RGB',(80,60),'blue').save(root/'sample.png')
Image.new('RGB',(80,60),'red').save(root/'sample.jpg')
with zipfile.ZipFile(root/'sample.zip','w') as z:z.writestr('folder/file.txt','hello')
with zipfile.ZipFile(root/'unsafe.zip','w') as z:z.writestr('../file.txt','bad')
font=FontBuilder(1000,isTTF=True);font.setupGlyphOrder(['.notdef','space']);font.setupCharacterMap({32:'space'})
pen=TTGlyphPen(None);glyph=pen.glyph();font.setupGlyf({'.notdef':glyph,'space':glyph});font.setupHorizontalMetrics({'.notdef':(500,0),'space':(500,0)});font.setupHorizontalHeader(ascent=800,descent=-200);font.setupNameTable({'familyName':'Test','styleName':'Regular','uniqueFontIdentifier':'Test Regular','fullName':'Test Regular','psName':'Test-Regular'});font.setupOS2();font.setupPost();font.save(root/'sample.ttf')
`,
        ],
        { signal },
      );
      const file = (name) => ({ path: join(root, name), extension: name.split('.').pop() });
      for (const tool of catalog.filter((tool) => tool.engine === 'python'))
        await t.test(`${tool.group}/${tool.id}`, async () => {
          const directory = join(root, `${tool.group}-${tool.id}`);
          await mkdir(directory);
          const settings = {
            ...Object.fromEntries(tool.fields.map((f) => [f.key, f.default])),
            format: tool.formats[0],
            password: 'secret',
            pages: '1',
          };
          let files = [file('sample.pdf')];
          if (tool.id === 'merge') files.push(file('sample.pdf'));
          if (tool.id === 'jpg-to-pdf') files = [file('sample.jpg')];
          if (tool.id === 'png-to-pdf' || tool.id === 'image') files = [file('sample.png')];
          if (tool.id === 'font') files = [file('sample.ttf')];
          if (tool.id === 'archive') files = [file('sample.zip')];
          const result = await processTool(tool, files, settings, directory, signal);
          assert.ok((await stat(result.path)).size > 10);
          if (result.format === 'pdf') {
            const pageCount = await run(
              python,
              [
                '-c',
                `from pypdf import PdfReader; import sys; r=PdfReader(sys.argv[1]); r.decrypt('secret') if r.is_encrypted else None; print(len(r.pages))`,
                result.path,
              ],
              { signal },
            );
            assert.equal(
              Number(pageCount),
              tool.id === 'merge'
                ? 4
                : tool.id === 'split' || ['jpg-to-pdf', 'png-to-pdf'].includes(tool.id)
                  ? 1
                  : 2,
            );
          }
        });
      const archive = catalog.find((tool) => tool.id === 'archive');
      await assert.rejects(
        processTool(archive, [file('unsafe.zip')], { format: 'zip' }, root, signal),
        /unsafe paths/,
      );
      const font = catalog.find((tool) => tool.id === 'font');
      for (const format of ['woff2', 'native']) {
        const result = await processTool(font, [file('sample.ttf')], { format }, root, signal);
        assert.ok((await stat(result.path)).size > 10);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test(
  'PDF compression preserves lossless output and bounds balanced lossy image quality',
  { timeout: 60000 },
  async (t) => {
    if (!(await capabilities())['pdf/compress'].available)
      return t.skip('Python dependencies are not installed.');
    const root = await mkdtemp(join(tmpdir(), 'suite-pdf-size-test-'));
    const python = process.env['TOOLS_PYTHON'] || '.venv/bin/python';
    const signal = AbortSignal.timeout(55000);
    const tool = catalog.find((tool) => tool.group === 'pdf' && tool.id === 'compress');
    const compress = async (name, settings = {}) => {
      const directory = await mkdtemp(join(root, 'result-'));
      return processTool(
        tool,
        [{ path: join(root, name), extension: 'pdf' }],
        {
          format: 'pdf',
          targetKB: 500,
          compressionMode: 'Lossless',
          losslessPages: '',
          protectedPageQuality: 'Lossless',
          ...settings,
        },
        directory,
        signal,
      );
    };
    try {
      await run(
        python,
        [
          '-c',
          `
import fitz, io, random, sys
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont
root=Path(sys.argv[1]); rng=random.Random(42)
image=Image.frombytes('RGB',(1200,1200),rng.randbytes(1200*1200*3))
stream=io.BytesIO();image.save(stream,'PNG')
alpha=Image.new('RGBA',(20,20),(255,0,0,100))
transparent=io.BytesIO();alpha.save(transparent,'PNG')
doc=fitz.open();xref=0
for i in range(2):
 page=doc.new_page(width=600,height=800)
 page.insert_text((40,40),'Preserved text '+str(i+1))
 xref=page.insert_image(fitz.Rect(20,60,580,620),stream=stream.getvalue(),xref=xref)
 page.insert_image(fitz.Rect(20,650,40,670),stream=transparent.getvalue())
doc.save(root/'images.pdf');doc.close()
base=fitz.open(root/'images.pdf')
image_data=base.extract_image(base[0].get_images()[0][0])['image'];base.close()
doc=fitz.open();xref=0
for i in range(2):
 page=doc.new_page(width=300,height=400)
 page.insert_text((20,30),'High quality page '+str(i+1))
 xref=page.insert_image(fitz.Rect(0,50,300,350),stream=image_data,xref=xref)
doc.save(root/'shared-high-res.pdf');doc.close()
doc=fitz.open(root/'images.pdf')
pix=fitz.Pixmap(fitz.csRGB,fitz.IRect(0,0,1200,1200),False);pix.clear_with(120)
doc[0].replace_image(doc[0].get_images()[0][0],pixmap=pix)
doc.save(root/'compressible.pdf',garbage=4);doc.close()
doc=fitz.open();doc.new_page().insert_text((40,40),'Small text')
doc.save(root/'small.pdf')
doc.embfile_add('data.bin',rng.randbytes(510000))
doc.save(root/'unreachable.pdf');doc.close()
scan=Image.frombytes('L',(1200,1200),bytes(220+value%36 for value in rng.randbytes(1200*1200)))
ImageDraw.Draw(scan).text((40,40),'Readable scanned text 0123456789',fill=0,font=ImageFont.load_default(size=32))
stream=io.BytesIO();scan.save(stream,'PNG')
doc=fitz.open();page=doc.new_page(width=600,height=800)
page.insert_text((40,40),'Preserved text')
page.insert_image(fitz.Rect(0,60,600,660),stream=stream.getvalue())
page.insert_image(fitz.Rect(20,700,40,720),stream=transparent.getvalue())
doc.save(root/'scan.pdf');doc.close()
# A 1.3 MB JPEG PDF that cannot fit by recompressing at full resolution.
noise=random.Random(15)
scan=Image.frombytes('L',(2400,2400),noise.randbytes(2400*2400))
draw=ImageDraw.Draw(scan);draw.rectangle((30,30,1800,320),fill=255)
for y,size,text in [(50,60,'Readable scanned text 0123456789'),(150,45,'Invoice number 12345 - Total: 500.00'),(240,36,'Small text: retain this receipt.')]:
 draw.text((50,y),text,fill=0,font=ImageFont.load_default(size=size))
stream=io.BytesIO();scan.save(stream,'JPEG',quality=18)
doc=fitz.open();page=doc.new_page(width=600,height=800)
page.insert_text((40,40),'Sharp PDF text')
page.insert_image(fitz.Rect(0,60,600,660),stream=stream.getvalue())
doc.save(root/'large-scan.pdf');doc.close()
# Six distinct scanned pages, about 1.3 MB in total.
noise=random.Random(6);doc=fitz.open()
for i in range(6):
 scan=Image.frombytes('RGB',(1200,1600),bytes(220+v%36 for v in noise.randbytes(1200*1600*3)))
 draw=ImageDraw.Draw(scan)
 for y,size,text in [(40,32,'Scanned page '+str(i+1)),(110,24,'Invoice number 12345 - Total: 500.00'),(180,20,'Small text: retain this receipt.')]:
  draw.text((40,y),text,fill='black',font=ImageFont.load_default(size=size))
 stream=io.BytesIO();scan.save(stream,'JPEG',quality=70)
 page=doc.new_page(width=600,height=800)
 page.insert_image(page.rect,stream=stream.getvalue())
 page.insert_text((40,780),'Sharp PDF text '+str(i+1))
doc.save(root/'six-scans.pdf');doc.close()
`,
          root,
        ],
        { signal },
      );
      assert.ok((await stat(join(root, 'images.pdf'))).size > 500000);
      await assert.rejects(compress('images.pdf'), /under 500 KB with lossless compression/);
      assert.ok((await stat(join(root, 'compressible.pdf'))).size > 500000);
      const reduced = await compress('compressible.pdf');
      assert.ok((await stat(reduced.path)).size < 500000);
      const fullQuality = await compress('images.pdf', { targetKB: 0 });
      for (const [source, result] of [
        ['compressible.pdf', reduced],
        ['images.pdf', fullQuality],
      ])
        await run(
          python,
          [
            '-c',
            `
import fitz, sys
original=fitz.open(sys.argv[1]);doc=fitz.open(sys.argv[2]);assert len(doc)==len(original)==2
for i,page in enumerate(doc):
 assert 'Preserved text '+str(i+1) in page.get_text()
 assert any(image[1] for image in page.get_images())
 assert page.rect==original[i].rect
 assert page.get_pixmap(matrix=fitz.Matrix(2,2),alpha=True).samples==original[i].get_pixmap(matrix=fitz.Matrix(2,2),alpha=True).samples
 assert sorted((image[2],image[3]) for image in page.get_images())==sorted((image[2],image[3]) for image in original[i].get_images())
`,
            join(root, source),
            result.path,
          ],
          { signal },
        );
      const small = await compress('small.pdf');
      assert.deepEqual(await readFile(small.path), await readFile(join(root, 'small.pdf')));
      await assert.rejects(compress('unreachable.pdf'), /PDF could not be reduced to under 500 KB/);
      const unlimited = await compress('unreachable.pdf', { targetKB: 0 });
      assert.ok((await stat(unlimited.path)).size >= 500000);
      const lossyMode = { compressionMode: 'Lossy (balanced)' };
      const sixSize = (await stat(join(root, 'six-scans.pdf'))).size;
      assert.ok(sixSize > 1300000 && sixSize < 1500000);
      await assert.rejects(
        compress('six-scans.pdf', lossyMode),
        /Smallest result:.*text scans, black & white/,
      );
      const smallerMode = { compressionMode: 'Lossy (text scans, black & white)' };
      await assert.rejects(
        compress('images.pdf', {
          ...smallerMode,
          losslessPages: '1',
          protectedPageQuality: 'Best quality',
        }),
        /Try Size priority/,
      );
      const prioritySettings = {
        ...smallerMode,
        losslessPages: '1',
        protectedPageQuality: 'Size priority (keep color)',
      };
      const priorityResult = await compress('images.pdf', prioritySettings);
      assert.ok((await stat(priorityResult.path)).size < 500000);
      await run(
        python,
        [
          '-c',
          `
import fitz, sys
source=fitz.open(sys.argv[1]);result=fitz.open(sys.argv[2])
assert len(source)==len(result)==2
for i,page in enumerate(result):
 assert source[i].get_text()==page.get_text()
 assert source[i].rect==page.rect
 image=next(image for image in page.get_images() if image[2]>100)
 assert 778<=image[2]<=1200 and 778<=image[3]<=1200
 assert fitz.Pixmap(result,image[0]).n==3
 assert page.get_pixmap().samples!=source[i].get_pixmap().samples
 assert any(image[1] for image in page.get_images())
`,
          join(root, 'images.pdf'),
          priorityResult.path,
        ],
        { signal },
      );
      await assert.rejects(compress('unreachable.pdf', prioritySettings), /Smallest result:/);
      await assert.rejects(
        compress('shared-high-res.pdf', { ...smallerMode, losslessPages: '1' }),
        /Selected pages remain lossless/,
      );
      const bestResult = await compress('shared-high-res.pdf', {
        ...smallerMode,
        losslessPages: '1',
        protectedPageQuality: 'Best quality',
      });
      assert.ok((await stat(bestResult.path)).size < 500000);
      await run(
        python,
        [
          '-c',
          `
import fitz, sys
source=fitz.open(sys.argv[1]);result=fitz.open(sys.argv[2])
assert len(source)==len(result)==2
for i,page in enumerate(result):
 assert source[i].get_text()==page.get_text()
 assert source[i].rect==page.rect
 image=page.get_images()[0]
 assert 625<=image[2]<=1200 and 625<=image[3]<=1200
 assert fitz.Pixmap(result,image[0]).n==3
 assert page.get_pixmap().samples!=source[i].get_pixmap().samples
`,
          join(root, 'shared-high-res.pdf'),
          bestResult.path,
        ],
        { signal },
      );
      await assert.rejects(
        compress('small.pdf', { protectedPageQuality: 'invalid' }),
        /Choose a valid Quality for selected pages/,
      );
      const protectedResult = await compress('six-scans.pdf', {
        ...smallerMode,
        losslessPages: '1,3',
      });
      assert.ok((await stat(protectedResult.path)).size < 500000);
      const sharedResult = await compress('images.pdf', {
        ...smallerMode,
        targetKB: 0,
        losslessPages: '1',
      });
      await run(
        python,
        [
          '-c',
          `
import fitz, sys
source=fitz.open(sys.argv[1]);result=fitz.open(sys.argv[2])
assert len(source)==len(result)==6
for i in [0,2]:
 assert source[i].get_pixmap(matrix=fitz.Matrix(2,2),alpha=True).samples==result[i].get_pixmap(matrix=fitz.Matrix(2,2),alpha=True).samples
for i in range(6):
 assert source[i].get_text()==result[i].get_text()
 assert source[i].rect==result[i].rect
assert source[1].get_pixmap().samples!=result[1].get_pixmap().samples
source=fitz.open(sys.argv[3]);result=fitz.open(sys.argv[4])
for i in range(2):
 assert source[i].get_pixmap(matrix=fitz.Matrix(2,2),alpha=True).samples==result[i].get_pixmap(matrix=fitz.Matrix(2,2),alpha=True).samples
`,
          join(root, 'six-scans.pdf'),
          protectedResult.path,
          join(root, 'images.pdf'),
          sharedResult.path,
        ],
        { signal },
      );
      for (const losslessPages of ['0', '7', '3-1', 'one'])
        await assert.rejects(
          compress('six-scans.pdf', { ...smallerMode, losslessPages }),
          /Choose page/,
        );
      const sixResult = await compress('six-scans.pdf', smallerMode);
      assert.ok((await stat(sixResult.path)).size < 500000);
      await run(
        python,
        [
          '-c',
          `
import fitz, sys
from PIL import Image, ImageChops, ImageStat
source=fitz.open(sys.argv[1]);result=fitz.open(sys.argv[2])
assert len(source)==len(result)==6
for i,page in enumerate(result):
 assert page.rect==source[i].rect
 assert page.get_text()==source[i].get_text()
 image=page.get_images()[0]
 assert 834<=image[2]<=1200 and 1112<=image[3]<=1600
 assert image[5] in ('DeviceGray','ICCBased')
 clip=fitz.Rect(0,0,600,130)
 a=source[i].get_pixmap(matrix=fitz.Matrix(2,2),clip=clip)
 b=page.get_pixmap(matrix=fitz.Matrix(2,2),clip=clip)
 a=Image.frombytes('RGB',(a.width,a.height),a.samples).convert('L').point(lambda v:255 if v>180 else 0)
 b=Image.frombytes('RGB',(b.width,b.height),b.samples).convert('L').point(lambda v:255 if v>180 else 0)
 assert ImageStat.Stat(ImageChops.difference(a,b)).mean[0]<12
`,
          join(root, 'six-scans.pdf'),
          sixResult.path,
        ],
        { signal },
      );
      await assert.rejects(compress('unreachable.pdf', smallerMode), /Smallest result:/);
      const largeSourceSize = (await stat(join(root, 'large-scan.pdf'))).size;
      assert.ok(largeSourceSize > 1300000 && largeSourceSize < 1400000);
      const balanced = await compress('large-scan.pdf', lossyMode);
      assert.ok((await stat(balanced.path)).size < 500000);
      await run(
        python,
        [
          '-c',
          `
import fitz, io, sys
from PIL import Image, ImageChops, ImageStat
source=fitz.open(sys.argv[1]);result=fitz.open(sys.argv[2])
assert len(result)==len(source)==1
assert source[0].get_text()==result[0].get_text()
assert source[0].rect==result[0].rect
image=result[0].get_images()[0]
assert 1250<=image[2]<2400 and 1250<=image[3]<2400
a=Image.open(io.BytesIO(source.extract_image(source[0].get_images()[0][0])['image'])).convert('L')
b=Image.open(io.BytesIO(result.extract_image(image[0])['image'])).convert('L')
a=a.resize(b.size,Image.Resampling.LANCZOS)
box=(30,20,920,165)
assert ImageStat.Stat(ImageChops.difference(a.crop(box),b.crop(box))).mean[0]<10
result[0].get_pixmap()
`,
          join(root, 'large-scan.pdf'),
          balanced.path,
        ],
        { signal },
      );
      assert.ok((await stat(join(root, 'scan.pdf'))).size > 500000);
      await assert.rejects(compress('scan.pdf'), /with lossless compression/);
      const lossy = await compress('scan.pdf', lossyMode);
      assert.ok((await stat(lossy.path)).size < 500000);
      const lossyUnlimited = await compress('scan.pdf', { ...lossyMode, targetKB: 0 });
      assert.ok((await stat(lossyUnlimited.path)).size < (await stat(join(root, 'scan.pdf'))).size);
      for (const result of [lossy, lossyUnlimited])
        await run(
          python,
          [
            '-c',
            `
import fitz, io, sys
from PIL import Image, ImageChops, ImageStat
source=fitz.open(sys.argv[1]);result=fitz.open(sys.argv[2])
assert len(source)==len(result)==1
assert source[0].get_text()==result[0].get_text()
assert source[0].rect==result[0].rect
before=source[0].get_images();after=result[0].get_images()
assert {(i[2],i[3]) for i in before}=={(i[2],i[3]) for i in after}
assert any(i[1] for i in after)
a=Image.open(io.BytesIO(source.extract_image(next(i[0] for i in before if i[2]==1200))['image'])).convert('L')
b=Image.open(io.BytesIO(result.extract_image(next(i[0] for i in after if i[2]==1200))['image'])).convert('L')
# Limit distortion over the actual scanned text, not only the page background.
assert ImageStat.Stat(ImageChops.difference(a.crop((30,30,650,90)),b.crop((30,30,650,90)))).mean[0]<10
result[0].get_pixmap()
`,
            join(root, 'scan.pdf'),
            result.path,
          ],
          { signal },
        );
      await assert.rejects(compress('unreachable.pdf', lossyMode), /with these quality settings/);
      await assert.rejects(
        compress('small.pdf', { compressionMode: 'invalid' }),
        /Choose a valid Compression mode/,
      );
      for (const targetKB of [-1, 100, '500', null])
        await assert.rejects(compress('small.pdf', { targetKB }), /Choose a valid Maximum size/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test(
  'installed Office, ebook, archive and speech engines produce usable downloads',
  { timeout: 180000 },
  async (t) => {
    const caps = await capabilities();
    const root = await mkdtemp(join(tmpdir(), 'suite-engines-test-'));
    const signal = AbortSignal.timeout(170000);
    const python = process.env['TOOLS_PYTHON'] || '.venv/bin/python';
    try {
      await run(
        python,
        [
          '-c',
          `
from pathlib import Path
from docx import Document
from openpyxl import Workbook
from PIL import Image
import zipfile
root=Path(r'${root}')
Image.new('RGB',(50,50),'blue').save(root/'sample.png')
doc=Document();doc.add_paragraph('Conversion test');doc.add_picture(str(root/'sample.png'));doc.save(root/'sample.docx')
book=Workbook();book.active.append(['Name','Value']);book.active.append(['Audio',42]);book.save(root/'sample.xlsx')
(root/'sample.txt').write_text('Conversion test. An ebook with some text.')
with zipfile.ZipFile(root/'sample.zip','w') as z:z.writestr('folder/test.txt','archive contents')
content='''<?xml version="1.0"?><office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:presentation="urn:oasis:names:tc:opendocument:xmlns:presentation:1.0" office:version="1.2"><office:body><office:presentation><draw:page draw:name="Slide 1"><draw:frame><draw:text-box><text:p>Presentation test</text:p></draw:text-box></draw:frame></draw:page></office:presentation></office:body></office:document-content>'''
manifest='''<?xml version="1.0"?><manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0" manifest:version="1.2"><manifest:file-entry manifest:full-path="/" manifest:media-type="application/vnd.oasis.opendocument.presentation"/><manifest:file-entry manifest:full-path="content.xml" manifest:media-type="text/xml"/></manifest:manifest>'''
with zipfile.ZipFile(root/'sample.odp','w') as z:
 z.writestr('mimetype','application/vnd.oasis.opendocument.presentation');z.writestr('content.xml',content);z.writestr('META-INF/manifest.xml',manifest)
`,
        ],
        { signal },
      );
      const cases = [
        ['pdf', 'word-to-pdf', 'sample.docx'],
        ['pdf', 'excel-to-pdf', 'sample.xlsx'],
        ['pdf', 'ppt-to-pdf', 'sample.odp'],
        ['convert', 'document', 'sample.docx'],
        ['convert', 'ebook', 'sample.txt'],
        ['convert', 'extract', 'sample.zip'],
        ['video', 'text-to-speech', null],
      ];
      for (const [group, id, input] of cases)
        await t.test(`${group}/${id}`, async (t) => {
          if (!caps[`${group}/${id}`].available) return t.skip('Optional engine is not installed.');
          const tool = catalog.find((tool) => tool.group === group && tool.id === id);
          const directory = join(root, `${group}-${id}`);
          await mkdir(directory);
          const settings = {
            ...Object.fromEntries(tool.fields.map((f) => [f.key, f.default])),
            format: tool.formats[0],
            text: 'Hello from Edit Made Easy.',
          };
          const files = input
            ? [{ path: join(root, input), extension: input.split('.').pop() }]
            : [];
          const result = await processTool(tool, files, settings, directory, signal);
          assert.ok((await stat(result.path)).size > 20);
          if (result.format === 'pdf') {
            const resultText = await run(
              python,
              ['-c', 'import fitz,sys; d=fitz.open(sys.argv[1]); print(len(d))', result.path],
              { signal },
            );
            assert.ok(Number(resultText.trim().split('\n').at(-1)) > 0);
          }
          if (id === 'document' || id === 'ebook') {
            for (const format of tool.formats.slice(1)) {
              const destination = join(directory, format);
              await mkdir(destination);
              const alternate = await processTool(
                tool,
                files,
                { ...settings, format },
                destination,
                signal,
              );
              assert.ok((await stat(alternate.path)).size > 10, `${id} ${format} is non-empty`);
              if (id === 'document' && format === 'html')
                assert.match(await readFile(alternate.path, 'utf8'), /src=["']data:image\//i);
            }
          }
          if (id === 'text-to-speech')
            await run(ffmpeg, ['-v', 'error', '-i', result.path, '-f', 'null', '-'], { signal });
        });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
